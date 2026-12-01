const assert = require("node:assert/strict");
const test = require("node:test");

function loadDevicesWithPool(pool) {
    const dbPath = require.resolve("../controller/db_connection");
    const registryPath = require.resolve("../controller/deviceRegistry");
    const devicesPath = require.resolve("../controller/devices");
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: pool };
    require.cache[registryPath] = {
        id: registryPath,
        filename: registryPath,
        loaded: true,
        exports: { assertRegisteredActiveDevice: async () => ({ serialNumber: "SN-1" }) }
    };
    delete require.cache[devicesPath];
    return require("../controller/devices");
}

test("a claimed device can be shared with two additional tenants", async () => {
    const queries = [];
    const pool = {
        async query(sql, params) {
            const query = String(sql);
            queries.push({ sql: query, params });
            if (query.includes("SELECT * FROM devices")) {
                return {
                    rowCount: 1,
                    rows: [{
                        device_mac: "DEVICE1",
                        tenant_id: "owner-tenant",
                        shared_tenant_ids: ["second-tenant"],
                        name: "Living room",
                        room: "living",
                        serial_number: "SN-1",
                        spark: [],
                        metadata: {},
                        is_pinned: false
                    }]
                };
            }
            if (query.includes("shared_tenant_ids = array_append")) {
                return {
                    rowCount: 1,
                    rows: [{
                        device_mac: "DEVICE1",
                        tenant_id: "owner-tenant",
                        name: "Living room",
                        room: "living",
                        serial_number: "SN-1",
                        spark: [],
                        metadata: {},
                        is_pinned: false,
                        aqi: null,
                        last_seen: null,
                        device_time: null
                    }]
                };
            }
            throw new Error(`Unexpected query: ${query}`);
        }
    };

    const { upsertDeviceMetadata } = loadDevicesWithPool(pool);
    const device = await upsertDeviceMetadata({ device_mac: "device1" }, "third-tenant");

    assert.equal(device.mac, "DEVICE1");
    assert.match(queries[1].sql, /cardinality\(shared_tenant_ids\) < 2/);
    assert.deepEqual(queries[1].params, ["DEVICE1", "third-tenant"]);
});

test("a fourth tenant is rejected once the device has three users", async () => {
    const pool = {
        async query(sql) {
            const query = String(sql);
            if (query.includes("SELECT * FROM devices")) {
                return {
                    rowCount: 1,
                    rows: [{
                        device_mac: "DEVICE1",
                        tenant_id: "owner-tenant",
                        shared_tenant_ids: ["second-tenant", "third-tenant"]
                    }]
                };
            }
            if (query.includes("shared_tenant_ids = array_append")) {
                return { rowCount: 0, rows: [] };
            }
            throw new Error(`Unexpected query: ${query}`);
        }
    };

    const { upsertDeviceMetadata } = loadDevicesWithPool(pool);
    await assert.rejects(
        upsertDeviceMetadata({ device_mac: "device1" }, "fourth-tenant"),
        /device user limit reached/
    );
});
