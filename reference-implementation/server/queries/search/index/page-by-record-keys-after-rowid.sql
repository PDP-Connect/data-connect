-- @terminator: many
-- @cursor_field: rowid
-- Reads the table in which SQLite's word index keeps its rows (c1 connection, c2 stream, c3 record, c4 field,
-- c5 text), because only that one has an index: a condition on the word index itself reads every row of it.
SELECT id AS rowid, c3 AS record_key, c4 AS field, c5 AS text
FROM lexical_search_index_content
WHERE c1 = ? AND c2 = ? AND id > ? AND c3 IN (SELECT value FROM json_each(?))
ORDER BY id
LIMIT ?
