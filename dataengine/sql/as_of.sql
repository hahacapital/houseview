-- Point-in-time series query. Shared by the TypeScript core and the Python DataEngine.
-- Named parameters: :ids (JSON array string), :as_of, :start (nullable), :end (nullable).
SELECT series_id, obs_date, value, available_at, vintage
FROM (
  SELECT
    o.series_id,
    o.obs_date,
    o.value,
    o.available_at,
    o.vintage,
    ROW_NUMBER() OVER (
      PARTITION BY o.series_id, o.obs_date
      ORDER BY o.available_at DESC, o.fetched_at DESC, o.vintage DESC
    ) AS rn
  FROM observations AS o
  WHERE o.series_id IN (SELECT value FROM json_each(:ids))
    AND o.available_at <= :as_of
    AND (:start IS NULL OR o.obs_date >= :start)
    AND (:end IS NULL OR o.obs_date <= :end)
)
WHERE rn = 1
ORDER BY series_id, obs_date;
