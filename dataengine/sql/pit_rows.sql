-- All vintages of the requested series visible at :as_of, for Python-side point-in-time views.
-- Named parameters: :ids (JSON array string), :as_of.
SELECT series_id, obs_date, value, available_at, vintage, fetched_at
FROM observations
WHERE series_id IN (SELECT value FROM json_each(:ids))
  AND available_at <= :as_of
ORDER BY series_id, obs_date, available_at, fetched_at, vintage;
