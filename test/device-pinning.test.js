const assert = require("node:assert/strict");
const test = require("node:test");

test("pinDeviceMetadata switches the tenant pin in one transaction", async () => {
    const transactionQueries = [];
    let released = false;
    const client = {
        async query(sql, params) {
            transactionQueries.push({ sql: String(sql), params });
            if (String(sql).includes("SELECT tenant_id")) {
                return { rowCount: 1, rows: [{ tenant_id: "tenant-1" }] };
            }
            if (String(sql).includes("SELECT device_mac")) {
                return { rowCount: 1, rows: [{ device_mac: "NEWDEVICE" }] };
            }
            return { rowCount: 1, rows: [] };
        },
        release() {
            released = true;
        }
    };
    const pool = {
        connect: async () => client,
        query: async () => ({
            rows: [{
                device_mac: "NEWDEVICE",
                tenant_id: "tenant-1",
                name: "Office",
                room: "office",
                serial_number: "SN-1",
                spark: [],
                metadata: {},
                is_pinned: true,
                aqi: null,
                last_seen: null,
                device_time: null
            }]
        })
    };

    const dbPath = require.resolve("../controller/db_connection");
    const registryPath = require.resolve("../controller/deviceRegistry");
    const devicesPath = require.resolve("../controller/devices");
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: pool };
    require.cache[registryPath] = {
        id: registryPath,
        filename: registryPath,
        loaded: true,
        exports: { assertRegisteredActiveDevice: async () => ({}) }
    };
    delete require.cache[devicesPath];

    const { pinDeviceMetadata } = require("../controller/devices");
    const pinned = await pinDeviceMetadata("newdevice", "tenant-1");

    assert.equal(pinned.mac, "NEWDEVICE");
    assert.equal(pinned.is_pinned, true);
    assert.equal(released, true);
    assert.match(transactionQueries[0].sql, /BEGIN/);
    assert.match(transactionQueries[1].sql, /tenant_id = \$1 OR \$1 = ANY\(shared_tenant_ids\)/);
    assert.deepEqual(transactionQueries[1].params, ["tenant-1", "NEWDEVICE"]);
    assert.match(transactionQueries[3].sql, /SET is_pinned = FALSE/);
    assert.match(transactionQueries[3].sql, /is_pinned = TRUE/);
    assert.match(transactionQueries[3].sql, /device_mac <> \$2/);
    assert.deepEqual(transactionQueries[3].params, ["tenant-1", "NEWDEVICE"]);
    assert.match(transactionQueries[4].sql, /is_pinned = TRUE/);
    assert.match(transactionQueries[4].sql, /device_mac = \$2/);
    assert.deepEqual(transactionQueries[4].params, ["tenant-1", "NEWDEVICE"]);
    assert.match(transactionQueries[5].sql, /COMMIT/);
});
