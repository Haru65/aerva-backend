const pool = require("../controller/db_connection");
const { getPayloadSsid } = require("../services/payloadNetwork");


const retrivelLatestData = async (deviceMac = null, tenantId = null) => {
    if (!tenantId) return null;

    try{
    const result = await pool.query(
        `SELECT mp.*
         FROM mqtt_payload mp
         INNER JOIN devices d ON UPPER(TRIM(d.device_mac)) = UPPER(TRIM(mp.device_mac))
         WHERE (d.tenant_id = $1 OR $1 = ANY(d.shared_tenant_ids))
           ${deviceMac ? "AND UPPER(TRIM(mp.device_mac)) = $2" : ""}
         ORDER BY mp.received_at DESC
         LIMIT 1`,
        deviceMac ? [tenantId, String(deviceMac).trim().toUpperCase()] : [tenantId]
    );
    
    const row = result.rows[0];
    if( !row) {
            return null;
        };
    return {
            id: row.id,
            device_mac: row.device_mac,
            ssid: getPayloadSsid(row.raw_payload),
            device_time: row.device_time,
            received_at: row.received_at,

            readings: {
                temperature: Number(row.temperature),
                humidity: Number(row.humidity),
                co_ppm: Number(row.co_ppm),
                o2_pct: Number(row.o2_pct),
                co2_ppm: Number(row.co2_ppm),
                pm1_0: Number(row.pm1_0),
                pm2_5: Number(row.pm2_5),
                pm10: Number(row.pm10),
                rssi: Number(row.rssi),
                aqi: Number(row.aqi),
                battery: row.battery == null ? null : Number(row.battery)
            },

            status: {
                o2_warn: row.o2_warn,
                time_status: row.time_status,
                mqtt_err: Number(row.mqtt_err)
            }
    };
}catch (err) {
        console.error("Error retrieving latest data:", err);
        throw err;
    }}
const allowedMetrics = {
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

const rangeToInterval = {
    "1h": "1 hour",
    "24h": "24 hours",
    "7d": "7 days",
    "30d": "30 days"
};

const graphDataRetrieval = async ({ deviceMac, metric, range, tenantId = null }) => {
    if (!tenantId) {
        return { device_mac: deviceMac, metric, range, points: [] };
    }

    const columnName = allowedMetrics[metric];
    if (!columnName) {
        throw new Error(`Invalid metric: ${metric}`);
    }

    const interval = rangeToInterval[range];
    if (!interval) {
        throw new Error(`Invalid range: ${range}`);
    }

    try {
        const result = await pool.query(
            `WITH graph_rows AS (
                SELECT
                    ${columnName} AS value,
                    COALESCE(
                      CASE
                        WHEN device_time ~ '^\\d{4}-\\d{2}-\\d{2}([ T]\\d{2}:\\d{2}(:\\d{2})?)?$'
                        THEN device_time::timestamp
                        ELSE NULL
                      END,
                      received_at
                    ) AS graph_time
                FROM mqtt_payload
                INNER JOIN devices d ON UPPER(TRIM(d.device_mac)) = UPPER(TRIM(mqtt_payload.device_mac))
                WHERE UPPER(TRIM(mqtt_payload.device_mac)) = UPPER(TRIM($1))
                  AND (d.tenant_id = $3 OR $3 = ANY(d.shared_tenant_ids))
            )
            SELECT
                graph_time AS time,
                value
            FROM graph_rows
            WHERE graph_time IS NOT NULL
              AND value IS NOT NULL
              AND graph_time >= NOW() - $2::interval
              AND graph_time <= NOW()
            ORDER BY graph_time ASC`,
            [deviceMac, interval, tenantId]
        );

        return {
            device_mac: deviceMac,
            metric,
            range,
            points: result.rows.map(row => ({
                time: row.time,
                value: row.value == null ? null : Number(row.value)
            }))
        };
    } catch (err) {
        console.error("Error retrieving graph data:", err);
        throw err;
    }
};

module.exports = { retrivelLatestData, graphDataRetrieval };
