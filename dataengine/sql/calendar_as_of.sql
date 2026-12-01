-- Point-in-time earnings calendar query. Shared by the TypeScript core and the Python DataEngine.
-- Named parameters: :symbols (JSON array string or NULL), :start, :end, :as_of.
-- fiscal_period '' means "unknown": those rows are grouped by event_date instead.
-- Per (symbol, kind, fiscal_period) the latest row visible at :as_of wins, then the date window applies.
-- Returns calendar ids ordered by event_date.
SELECT id
FROM (
  SELECT
    c.id,
    c.symbol,
    c.kind,
    c.event_date,
    ROW_NUMBER() OVER (
      PARTITION BY c.symbol, c.kind, c.fiscal_period,
        CASE WHEN c.fiscal_period = '' THEN c.event_date ELSE '' END
      ORDER BY c.available_at DESC, c.fetched_at DESC, c.id DESC
    ) AS rn
  FROM calendar AS c
  WHERE c.available_at <= :as_of
    AND (:symbols IS NULL OR c.symbol IN (SELECT value FROM json_each(:symbols)))
)
WHERE rn = 1
  AND event_date >= :start
  AND event_date <= :end
ORDER BY event_date, symbol, kind, id;
