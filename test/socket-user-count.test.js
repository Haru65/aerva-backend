const test = require("node:test");
const assert = require("node:assert/strict");

const { countDistinctSocketUsers } = require("../services/socket_service");

test("active user count deduplicates multiple sessions for one account", () => {
    const sockets = [
        { user: { id: "user-1" } },
        { user: { id: "user-1" } },
        { user: { id: "user-2" } },
        { user: {} },
        {}
    ];

    assert.equal(countDistinctSocketUsers(sockets), 2);
});

test("active user count handles an empty socket collection", () => {
    assert.equal(countDistinctSocketUsers(), 0);
});
