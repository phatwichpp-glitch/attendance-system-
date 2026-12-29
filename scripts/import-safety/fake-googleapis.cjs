// In-memory stand-in for the slice of `googleapis` that lib/sheets.ts uses, so the
// real import route + lib/sheets.ts code can run against seeded data with no
// Google account. Values behave like the Sheets API's RAW/FORMATTED round trip:
// everything comes back as strings, trailing empty rows/cells are omitted.
// State lives on globalThis.__fakeSheets so the test can seed and inspect it.

const state = (globalThis.__fakeSheets ??= {
  tabs: new Map(), // title -> string[][] (row 0 = header row 1)
  writes: [], // { op, tab, range }
  failNext: null, // { op, tab, error?, skip? } -> throw once on a matching call (after `skip` of them)
});

const colToIdx = (c) => [...c].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;

function parseRange(range) {
  const [tab, a1 = "A1:ZZ"] = range.split("!");
  const m = a1.match(/^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/);
  if (!m) throw new Error(`fake sheets: bad range ${range}`);
  return {
    tab,
    c0: colToIdx(m[1]),
    r0: m[2] ? +m[2] - 1 : 0,
    c1: m[3] ? colToIdx(m[3]) : colToIdx(m[1]),
    r1: m[4] ? +m[4] - 1 : Infinity,
  };
}

function grid(tab) {
  if (!state.tabs.has(tab)) {
    // Shaped like the real Sheets API error: HTTP 400.
    throw Object.assign(new Error(`fake sheets: Unable to parse range: ${tab} (no such tab)`), {
      code: 400,
      response: { status: 400 },
    });
  }
  return state.tabs.get(tab);
}

function maybeFail(op, tab) {
  if (state.failNext && state.failNext.op === op && state.failNext.tab === tab) {
    if (state.failNext.skip-- > 0) return;
    const { error } = state.failNext;
    state.failNext = null;
    throw error ?? new Error(`fake sheets: injected ${op} failure on ${tab}`);
  }
}

function writeCells(g, r0, c0, values) {
  values.forEach((row, i) => {
    const r = r0 + i;
    while (g.length <= r) g.push([]);
    row.forEach((v, j) => {
      while (g[r].length <= c0 + j) g[r].push("");
      g[r][c0 + j] = v == null ? "" : String(v);
    });
  });
}

const trimRow = (row) => {
  const out = [...row];
  while (out.length && out[out.length - 1] === "") out.pop();
  return out;
};

function readRange(range) {
  const { tab, r0, r1, c0, c1 } = parseRange(range);
  maybeFail("get", tab);
  const g = grid(tab);
  const rows = g.slice(r0, r1 === Infinity ? undefined : r1 + 1).map((row) => trimRow(row.slice(c0, c1 + 1)));
  while (rows.length && rows[rows.length - 1].length === 0) rows.pop();
  return rows.length ? rows : undefined;
}

const values = {
  async get({ range }) {
    return { data: { values: readRange(range) } };
  },
  // One request, several ranges — what lib/sheets.ts getSessionView uses.
  async batchGet({ ranges }) {
    return { data: { valueRanges: ranges.map((range) => ({ range, values: readRange(range) })) } };
  },
  async update({ range, requestBody }) {
    const { tab, r0, c0 } = parseRange(range);
    state.writes.push({ op: "update", tab, range });
    maybeFail("update", tab);
    writeCells(grid(tab), r0, c0, requestBody.values);
    return { data: {} };
  },
  async append({ range, requestBody }) {
    const { tab, c0 } = parseRange(range);
    state.writes.push({ op: "append", tab, range });
    maybeFail("append", tab);
    const g = grid(tab);
    let last = g.length - 1;
    while (last >= 0 && trimRow(g[last]).length === 0) last--;
    writeCells(g, last + 1, c0, requestBody.values);
    return { data: {} };
  },
  async clear({ range }) {
    const { tab, r0, r1, c0, c1 } = parseRange(range);
    state.writes.push({ op: "clear", tab, range });
    maybeFail("clear", tab);
    const g = grid(tab);
    for (let r = r0; r < g.length && r <= r1; r++) {
      for (let c = c0; c <= c1 && c < g[r].length; c++) g[r][c] = "";
    }
    return { data: {} };
  },
  async batchUpdate({ requestBody }) {
    for (const d of requestBody.data) await values.update({ range: d.range, requestBody: { values: d.values } });
    return { data: {} };
  },
};

const spreadsheets = {
  values,
  async get() {
    return { data: { sheets: [...state.tabs.keys()].map((title) => ({ properties: { title } })) } };
  },
  async batchUpdate({ requestBody }) {
    for (const r of requestBody.requests) {
      if (r.addSheet) {
        state.writes.push({ op: "addSheet", tab: r.addSheet.properties.title });
        state.tabs.set(r.addSheet.properties.title, []);
      } else if (r.deleteDimension || r.deleteSheet) {
        state.writes.push({ op: "structural-delete", tab: "?" });
      }
    }
    return { data: {} };
  },
  async create() {
    throw new Error("fake sheets: create() must not be called — the seeded AttendanceDB should be found");
  },
};

const drive = {
  files: {
    async list() {
      return { data: { files: [{ id: "FAKE_SHEET", name: "AttendanceDB", createdTime: "2026-11-30T00:00:00Z" }] } };
    },
    async update() {
      state.writes.push({ op: "drive.update", tab: "(drive)" });
      return { data: {} };
    },
  },
};

class OAuth2 { setCredentials() {} }

module.exports = {
  google: {
    auth: { OAuth2 },
    sheets: () => ({ spreadsheets }),
    drive: () => drive,
  },
};
