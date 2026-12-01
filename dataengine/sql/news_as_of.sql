-- Point-in-time news query. Shared by the TypeScript core and the Python DataEngine.
-- Named parameters: :symbols (JSON array string or NULL), :since, :until (nullable), :as_of, :limit.
-- Returns news ids ordered newest first; symbols are loaded separately from news_symbols.
SELECT n.id
FROM news AS n
WHERE n.available_at <= :as_of
  AND n.published_at >= :since
  AND (:until IS NULL OR n.published_at <= :until)
  AND (
    :symbols IS NULL
    OR EXISTS (
      SELECT 1 FROM news_symbols AS s
      WHERE s.news_id = n.id
        AND s.symbol IN (SELECT value FROM json_each(:symbols))
    )
  )
ORDER BY n.published_at DESC, n.id ASC
LIMIT :limit;
