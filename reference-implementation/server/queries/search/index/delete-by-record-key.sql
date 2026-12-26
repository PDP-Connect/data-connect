-- @terminator: exec
-- Reads the table in which SQLite's word index keeps its rows (c1 connection, c2 stream, c3 record, c4 field,
-- c5 text), because only that one has an index: a condition on the word index itself reads every row of it.
DELETE FROM lexical_search_index
WHERE rowid IN (SELECT id FROM lexical_search_index_content WHERE c1 = ? AND c2 = ? AND c3 = ?)
