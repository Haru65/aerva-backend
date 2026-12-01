const pool = require("../controller/db_connection");
const { assertRegisteredActiveDevice } = require("./deviceRegistry");
const { getPayloadSsid } = require("../services/payloadNetwork");

const DEFAULT_SPARK = [10, 9, 11, 8, 10, 9, 11, 10];
const ONLINE_WINDOW_MS = 60 * 1000;

function normalizeDeviceMac(deviceMac) {
    return String(deviceMac || "").trim().toUpperCase();
}

function fallbackDeviceName(deviceMac) {
    const mac = normalizeDeviceMac(deviceMac);
    return mac ? `Device ${mac.slice(-4)}` : "AERVA Device";
}

function statusFromAqi(aqi) {
    if (aqi == null || Number.isNaN(Number(aqi))) return "off";
    const value = Number(aqi);
    if (value <= 100) return "green";
    if (value <= 300) return "warn";
    return "bad";
}

function isDeviceOnline(lastSeen) {
    if (!lastSeen) return false;
    const lastSeenMs = new Date(lastSeen).getTime();
    if (Number.isNaN(lastSeenMs)) return false;
    return Date.now() - lastSeenMs <= ONLINE_WINDOW_MS;
}

function rowToDevice(row) {
    const aqi = row.aqi == null ? null : Number(row.aqi);
    const lastSeen = row.last_seen || null;
    const online = isDeviceOnline(lastSeen);
    const airStatus = statusFromAqi(aqi);
    return {
        id: row.device_mac,
        mac: row.device_mac,
        name: row.name || fallbackDeviceName(row.device_mac),
        ssid: getPayloadSsid(row.raw_payload) || getMetadataSsid(row.metadata),
        room: row.room || "other",
        sn: row.serial_number || "",
        is_pinned: row.is_pinned === true,
        aqi,
        temperature: row.temperature == null ? null : Number(row.temperature),
        humidity: row.humidity == null ? null : Number(row.humidity),
        battery: row.battery == null ? null : Number(row.battery),
        status: online ? airStatus : "off",
        airStatus,
        connection_status: online ? "online" : "offline",
        online,
        last_seen: lastSeen,
        device_time: row.device_time || null,
        spark: Array.isArray(row.spark) && row.spark.length ? row.spark : DEFAULT_SPARK,
        metadata: row.metadata || {}
    };
}

function getMetadataSsid(metadata) {
    if (!metadata || typeof metadata !== "object") return null;
    const candidates = [
        metadata.ssid,
        metadata.wifiSsid,
        metadata.wifi_ssid,
        metadata.network?.ssid
    ];
    const ssid = candidates.find(value => typeof value === "string" && value.trim());
    return ssid?.trim() || null;
}

const listDeviceMetadata = async (tenantId) => {
    if (!tenantId) return [];

    const result = await pool.query(`
        WITH latest_payload AS (
            SELECT DISTINCT ON (UPPER(TRIM(device_mac)))
                UPPER(TRIM(device_mac)) AS device_mac,
                aqi,
                temperature,
                humidity,
                battery,
                raw_payload,
                received_at AS last_seen,
                device_time
            FROM mqtt_payload
            WHERE device_mac IS NOT NULL AND TRIM(device_mac) <> ''
            ORDER BY UPPER(TRIM(device_mac)), received_at DESC
        )
        SELECT
            d.device_mac,
            d.tenant_id,
            d.shared_tenant_ids,
            d.name,
            d.room,
            d.serial_number,
            d.spark,
            d.metadata,
            d.is_pinned,
            latest_payload.aqi,
            latest_payload.temperature,
            latest_payload.humidity,
            latest_payload.battery,
            latest_payload.raw_payload,
            latest_payload.last_seen,
            latest_payload.device_time
        FROM devices d
        LEFT JOIN latest_payload ON latest_payload.device_mac = UPPER(TRIM(d.device_mac))
        WHERE d.tenant_id = $1 OR $1 = ANY(d.shared_tenant_ids)
        ORDER BY d.created_at ASC, d.name ASC
    `, [tenantId]);

    return result.rows.map(rowToDevice);
};

const upsertDeviceMetadata = async ({ device_mac, name, room, sn, serial_number, spark, metadata }, tenantId = null) => {
    const deviceMac = normalizeDeviceMac(device_mac);
    if (!deviceMac) {
        throw new Error("device_mac is required");
    }
    if (!tenantId) {
        throw new Error("tenant_id is required");
    }
    const registeredDevice = await assertRegisteredActiveDevice(deviceMac);

    const existing = await pool.query(
        "SELECT * FROM devices WHERE device_mac = $1",
        [deviceMac]
    );
    const existingDevice = existing.rows[0] || null;
    const existingTenantId = existingDevice?.tenant_id || null;
    if (existingTenantId && existingTenantId !== tenantId) {
        const shared = await pool.query(`
            UPDATE devices
            SET
                shared_tenant_ids = array_append(shared_tenant_ids, $2),
                updated_at = NOW()
            WHERE device_mac = $1
              AND NOT ($2 = ANY(shared_tenant_ids))
              AND cardinality(shared_tenant_ids) < 2
            RETURNING
                device_mac,
                tenant_id,
                name,
                room,
                serial_number,
                spark,
                metadata,
                is_pinned,
                NULL::numeric AS aqi,
                NULL::timestamp AS last_seen,
                NULL::varchar AS device_time
        `, [deviceMac, tenantId]);

        if (shared.rowCount > 0) return rowToDevice(shared.rows[0]);
        if ((existingDevice.shared_tenant_ids || []).includes(tenantId)) {
            return rowToDevice({
                ...existingDevice,
                aqi: null,
                last_seen: null,
                device_time: null
            });
        }
        throw new Error("device user limit reached");
    }

    const result = await pool.query(`
        INSERT INTO devices (
            device_mac,
            tenant_id,
            name,
            room,
            serial_number,
            spark,
            metadata
        )
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
        ON CONFLICT (device_mac) DO UPDATE SET
            tenant_id = EXCLUDED.tenant_id,
            name = EXCLUDED.name,
            room = EXCLUDED.room,
            serial_number = EXCLUDED.serial_number,
            spark = EXCLUDED.spark,
            metadata = EXCLUDED.metadata,
            updated_at = NOW()
        RETURNING
            device_mac,
            tenant_id,
            name,
            room,
            serial_number,
            spark,
            metadata,
            is_pinned,
            NULL::numeric AS aqi,
            NULL::timestamp AS last_seen,
            NULL::varchar AS device_time
    `, [
        deviceMac,
        tenantId,
        String(name || fallbackDeviceName(deviceMac)).trim(),
        String(room || "other").trim(),
        sn || serial_number || registeredDevice.serialNumber || null,
        JSON.stringify(Array.isArray(spark) && spark.length ? spark : DEFAULT_SPARK),
        JSON.stringify(metadata || {})
    ]);

    return rowToDevice(result.rows[0]);
};

const updateDeviceMetadata = async (deviceMac, changes, tenantId = null) => {
    const currentMac = normalizeDeviceMac(deviceMac);
    if (!currentMac) {
        throw new Error("device_mac is required");
    }
    if (!tenantId) {
        throw new Error("tenant_id is required");
    }

    const current = await pool.query(
        "SELECT * FROM devices WHERE device_mac = $1 AND (tenant_id = $2 OR $2 = ANY(shared_tenant_ids))",
        [currentMac, tenantId]
    );
    if (current.rowCount === 0) {
        throw new Error("device not found");
    }
    const existing = current.rows[0] || {
        device_mac: currentMac,
        name: fallbackDeviceName(currentMac),
        room: "other",
        serial_number: null,
        spark: DEFAULT_SPARK,
        metadata: {}
    };

    // This device is already owned by the tenant, so update its metadata
    // directly. Reusing the claim/upsert path here would re-check the hardware
    // registry and could prevent an existing room from being renamed.
    const result = await pool.query(`
        UPDATE devices
        SET
            name = $3,
            room = $4,
            serial_number = $5,
            spark = $6::jsonb,
            metadata = $7::jsonb,
            updated_at = NOW()
        WHERE device_mac = $1
          AND (tenant_id = $2 OR $2 = ANY(shared_tenant_ids))
        RETURNING
            device_mac,
            tenant_id,
            name,
            room,
            serial_number,
            spark,
            metadata,
            is_pinned,
            NULL::numeric AS aqi,
            NULL::timestamp AS last_seen,
            NULL::varchar AS device_time
    `, [
        currentMac,
        tenantId,
        String(changes.name ?? existing.name).trim() || existing.name,
        String(changes.room ?? existing.room).trim() || existing.room,
        changes.sn ?? changes.serial_number ?? existing.serial_number,
        JSON.stringify(changes.spark ?? existing.spark ?? DEFAULT_SPARK),
        JSON.stringify(changes.metadata ?? existing.metadata ?? {})
    ]);

    if (result.rowCount === 0) {
        throw new Error("device not found");
    }

    return rowToDevice(result.rows[0]);
};

const pinDeviceMetadata = async (deviceMac, tenantId = null) => {
    const currentMac = normalizeDeviceMac(deviceMac);
    if (!currentMac) {
        throw new Error("device_mac is required");
    }
    if (!tenantId) {
        throw new Error("tenant_id is required");
    }

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const target = await client.query(`
            SELECT tenant_id
            FROM devices
            WHERE device_mac = $2
              AND (tenant_id = $1 OR $1 = ANY(shared_tenant_ids))
            FOR UPDATE
        `, [tenantId, currentMac]);
        if (target.rowCount === 0) {
            throw new Error("device not found");
        }
        const ownerTenantId = target.rows[0].tenant_id;
        const tenantDevices = await client.query(`
            SELECT device_mac
            FROM devices
            WHERE tenant_id = $1
            ORDER BY device_mac
            FOR UPDATE
        `, [ownerTenantId]);
        const ownsTarget = tenantDevices.rows.some(row => normalizeDeviceMac(row.device_mac) === currentMac);
        if (!ownsTarget) {
            throw new Error("device not found");
        }

        // Clear the existing pin before setting the new one. Doing both in a
        // single UPDATE can trip the partial unique index when PostgreSQL
        // happens to update the target row before the currently pinned row.
        await client.query(`
            UPDATE devices
            SET is_pinned = FALSE
            WHERE tenant_id = $1
              AND is_pinned = TRUE
              AND device_mac <> $2
        `, [ownerTenantId, currentMac]);
        await client.query(`
            UPDATE devices
            SET
                is_pinned = TRUE,
                updated_at = NOW()
            WHERE tenant_id = $1
              AND device_mac = $2
        `, [ownerTenantId, currentMac]);
        await client.query("COMMIT");
    } catch (err) {
        await client.query("ROLLBACK");
        throw err;
    } finally {
        client.release();
    }

    const devices = await listDeviceMetadata(tenantId);
    return devices.find(device => device.mac === currentMac) || null;
};

const deleteDeviceMetadata = async (deviceMac, tenantId = null) => {
    const currentMac = normalizeDeviceMac(deviceMac);
    if (!currentMac) {
        throw new Error("device_mac is required");
    }
    if (!tenantId) {
        throw new Error("tenant_id is required");
    }

    const sharedRemoval = await pool.query(`
        UPDATE devices
        SET shared_tenant_ids = array_remove(shared_tenant_ids, $2), updated_at = NOW()
        WHERE device_mac = $1 AND $2 = ANY(shared_tenant_ids)
        RETURNING device_mac
    `, [currentMac, tenantId]);
    if (sharedRemoval.rowCount > 0) return true;

    const result = await pool.query(
        "DELETE FROM devices WHERE device_mac = $1 AND tenant_id = $2 RETURNING device_mac",
        [currentMac, tenantId]
    );

    return result.rowCount > 0;
};

const ensureDeviceMetadata = async (deviceMac) => {
    const currentMac = normalizeDeviceMac(deviceMac);
    if (!currentMac) return null;

    await pool.query(`
        INSERT INTO devices (device_mac, name, room, spark)
        VALUES ($1, $2, 'other', $3::jsonb)
        ON CONFLICT (device_mac) DO NOTHING
    `, [
        currentMac,
        fallbackDeviceName(currentMac),
        JSON.stringify(DEFAULT_SPARK)
    ]);
};



const AllowedMetrics = {
    temperature: "temperature",
    humidity: "humidity",
    co_ppm: "co_ppm",
    o2_pct: "o2_pct",
    co2_ppm: "co2_ppm",
    pm1_0: "pm1_0",
    pm2_5: "pm2_5",
    pm10: "pm10",
    aqi: "aqi",
    rssi: "rssi"
};

const metricConfig = {
    co2_ppm: {
        column: "co2_ppm",
        title: "Carbon Dioxide",
        category: "GAS",
        unit: "ppm",
        gaugeMin: 0,
        gaugeMax: 3000,
        bands: [
            { label: "GREEN", min: 0, max: 800, status: "good" },
            { label: "YELLOW", min: 800, max: 1500, status: "moderate" },
            { label: "RED", min: 1500, max: 3000, status: "bad" }
        ]
    },

    pm2_5: {
        column: "pm2_5",
        title: "PM2.5",
        category: "AIR",
        unit: "µg/m³",
        gaugeMin: 0,
        gaugeMax: 500,
        bands: [
            { label: "GREEN", min: 0, max: 60, status: "good" },
            { label: "YELLOW", min: 60, max: 250, status: "moderate" },
            { label: "RED", min: 250, max: 500, status: "bad" }
        ]
    },

    temperature: {
        column: "temperature",
        title: "Temperature",
        category: "CLIMATE",
        unit: "°C",
        gaugeMin: 0,
        gaugeMax: 45,
        bands: [
            { label: "COOL", min: 0, max: 20, status: "cool" },
            { label: "OPTIMAL", min: 20, max: 26, status: "optimal" },
            { label: "WARM", min: 26, max: 45, status: "warm" }
        ]
    },

    humidity: {
        column: "humidity",
        title: "Humidity",
        category: "CLIMATE",
        unit: "%",
        gaugeMin: 0,
        gaugeMax: 100,
        bands: [
            { label: "DRY", min: 0, max: 30, status: "dry" },
            { label: "GOOD", min: 30, max: 60, status: "good" },
            { label: "HUMID", min: 60, max: 100, status: "humid" }
        ]
    },
    co_ppm: {
        column: "co_ppm",
        title: "Carbon Monoxide",
        category: "GAS",
        unit: "ppm",
        gaugeMin: 0,
        gaugeMax:35,
        bands:[
            {label:"GREEN",min:0,max:9,status:"good"},
            {label:"YELLOW",min:9,max:25,status:"moderate"},
            {label:"RED",min:25,max:35,status:"bad"}
        ]
    },
    o2_pct: {
        column: "o2_pct",
        title: "Oxygen",
        category: "GAS",
        unit: "%",
        gaugeMin: 0,
        gaugeMax: 25, 
        bands: [
            { label: "RED", min: 0, max: 18, status: "bad" },
            { label: "YELLOW", min: 18, max: 19.5, status: "moderate" },
            { label: "GREEN", min: 19.5, max: 23, status: "good" },
            { label: "RED", min: 23, max: 25, status: "bad" }
        ]},
    aqi: {
        column: "aqi",
        title: "Air Quality Index",
        category: "AIR",
        unit: "",
        gaugeMin: 0,
        gaugeMax: 500,
        bands: [
            { label: "GREEN", min: 0, max: 100, status: "good" },
            { label: "YELLOW", min: 100, max: 300, status: "moderate" },
            { label: "RED", min: 300, max: 500, status: "bad" },
        ]}
};

const liveAggregateData = async (device_mac,metric,range, tenantId = null) => {
    const deviceMac = device_mac;
    if (!tenantId) return null;
    
    try {
        if (!AllowedMetrics[metric]) {
            throw new Error("Invalid metric");
        }
        const column = metricConfig[metric]
        if (!column) {
            throw new Error("Metric configuration not found");
        }

        const configColumn = column.column;
        const result = await pool.query(`
            WITH latest AS (
                SELECT mp.${configColumn} AS latest_value, mp.received_at
                FROM mqtt_payload mp
                INNER JOIN devices d ON UPPER(TRIM(d.device_mac)) = UPPER(TRIM(mp.device_mac))
                WHERE UPPER(TRIM(mp.device_mac)) = UPPER(TRIM($1))
                  AND (d.tenant_id = $3 OR $3 = ANY(d.shared_tenant_ids))
                ORDER BY mp.received_at DESC
                LIMIT 1
                ),
            stats AS (
                SELECT 
                AVG (mp.${configColumn}) AS avg_value,
                MAX (mp.${configColumn}) AS peak_value
                FROM mqtt_payload mp
                INNER JOIN devices d ON UPPER(TRIM(d.device_mac)) = UPPER(TRIM(mp.device_mac))
                WHERE UPPER(TRIM(mp.device_mac)) = UPPER(TRIM($1))
                  AND (d.tenant_id = $3 OR $3 = ANY(d.shared_tenant_ids))
                  AND mp.received_at  >= NOW() - $2 ::interval     

            )
            SELECT 
            latest.latest_value,
            latest.received_at,
            stats.avg_value,
            stats.peak_value
            
            FROM latest, stats;
        `, 
        [deviceMac, range === "24h" ? "24 hours" : "24 hours", tenantId ]);
        const row = result.rows[0];
        if(!row){
            console.error("No data found for the specified device and metric");
            return null;    
        }
        const current = row.latest_value;
        const average_value = row.avg_value;
        const peak_value = row.peak_value;
        const received_at = row.received_at;
        
        return {
            device_mac: deviceMac,
            metric,
            topic: metricConfig[metric].title,
            category: metricConfig[metric].category,
            unit: metricConfig[metric].unit,
            current_value: current,
            
            
            stats: {
                avg_24hr: average_value,
                peak_today: peak_value,
                received_at: received_at
            },
            
            bands : metricConfig[metric].bands,
            gauge: {
                min: column.gaugeMin,
                max: column.gaugeMax,
                
            },

        }}catch (err) {
        console.error("Error retrieving live aggregate data:", err);
        throw err;
    }
};
            
                
                
                
module.exports = {
    liveAggregateData,
    listDeviceMetadata,
    upsertDeviceMetadata,
    updateDeviceMetadata,
    pinDeviceMetadata,
    deleteDeviceMetadata,
    ensureDeviceMetadata
};
