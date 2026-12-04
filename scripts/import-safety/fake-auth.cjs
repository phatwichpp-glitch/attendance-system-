// Stand-in for @/auth: every route call is "signed in" with a dummy token.
module.exports = { auth: async () => ({ access_token: "FAKE_TOKEN", user: { email: "teacher@example.test" } }) };
