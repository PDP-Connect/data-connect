# Search for a common word in a large library

Status: design chosen and built for SQLite. Numbers are from made-up data.

## The problem

In the desktop app with about a million records, a search for a word that is in half of them took about 17 seconds the
first time and 3.5 seconds later (measured for #2114). Rare words answer in under half a second.

## Cause

SQLite's full-text index (FTS5) finds and scores words quickly. It cannot say what a found entry belongs to: connection,
list and field are `UNINDEXED` columns, which it keeps in one table beside the text (`lexical_search_index_content`). The
search did three things for more entries than it shows:

1. For each match, one read in that table of texts, only to learn its connection, list and field.
2. For the best 200 of each connection, list and field, a read of the text and of the whole record: thousands of rows for
   a page of 25.
3. A search in up to three lists asked for each list alone, and each time read every match of the whole library.

PostgreSQL does not have this problem. Its index holds the connection, list and field beside the words, and each query
stops after 200 candidates.

## Designs

| | A. Index of places (chosen) | B. Row numbers that hold the list | C. Newest matches only |
|---|---|---|---|
| Idea | A second index on FTS5's own table, by row number, holds connection, list, field and record key, without the text. Rank all matches with it; read texts only for the page shown. | Number the entries so that each list has its own range. Read only the ranges the reader may see. | Take the newest N matches of each list and rank only those. |
| Order of the results | Unchanged | Unchanged | Changes for common words, see below |
| Work for a search | Each match once, in small tables | Each match once; in one list, only its own matches | N per list |
| Disk | About 60 to 90 bytes for each entry | None in the end; twice the word index while it is rebuilt | As B |
| Each save | One more index row | About the same | About the same |
| Grants and hidden fields | A match counts only if its connection, list and field are among those the search may read; this is decided before its text is read | The same, by range | The same, by range |
| Upgrade | One `CREATE INDEX` at the first start. Stopped halfway, SQLite undoes it and the next start does it again | The whole word index is built again under a second name; every write goes to both until it is done | As B |
| Going back to an older version | Works: SQLite keeps the index right whoever writes | The old version finds no table and builds its own; on return everything is built again | As B |
| PostgreSQL | Unchanged | Unchanged | Would have to change too, to give the same order |

**Why A.** It removes causes 1 to 3 and changes nothing a reader sees. The work still grows with the number of matches, but
each match costs a look-up in small tables instead of one in the table of texts.

**Why not B now.** It is better for a search in one list. It needs a rebuild of everybody's index and a second write path
until that is done. It stays possible after A, if a library of several million records needs it.

**Why not C.** The 25 best results would come from the newest matches only. Example: somebody searches "harbor", which is
in 500,000 messages. Today the first result is the short message "Harbor?" from 2019, because it is about nothing else.
With C it would be missing as soon as N newer messages mention the word. That is a good order for "newest first", which
should be a choice the reader makes, and is not what "best match" promises.

### Tried and refused

- **Triggers that fill a table of our own.** SQLite accepts a trigger on FTS5's table only with its protection for such
  tables switched off. With the protection on, which is how our driver opens every database, it then refuses to open the
  database at all ("malformed database schema"). A plain index has no such effect.
- **The same index with the connections as a list in the condition** (`c1 IN (...)`). SQLite then looks up each match once
  for each connection, and the search is slower than without the index. The connections must be joined after the look-up.

## What a reader can notice

- The results, their order, their excerpts and the count are the same.
- The first page is as before. A later page now reads the records when it is shown, not when the search was made: a record
  deleted in between is gone from it, so that page can be shorter. A record whose text changed and no longer matches stays,
  without an excerpt.
- Searches by apps rank a match by its own text only, so that an app learns nothing about data it may not see. That order
  is unchanged. It needs the text of each match in the lists the app may read, so a common word in one very large list stays
  slow for an app. Only the matches outside those lists have become cheap.

## Expect it to work because

A common word is slow because of reads in the table of texts, one for each match. The new index answers the same question
with a covering index, which the query plan shows and a test holds fast. The assumption most likely to be wrong was that a
second index is quicker than the table: an earlier trial had found it slower. That trial had the repeated look-up described
above; with one look-up for each match it is quicker.

## Prior art

- SQLite documents the columns of the content table and that `UNINDEXED` columns are not in the full-text index:
  https://sqlite.org/fts5.html (sections 4.1 and 9.4).
- Xapian, used by mail programs, makes "sort by date" quick by adding documents in date order and reading them in
  descending order of their number: https://xapian.org/docs/sorting.html. That is design C, for a date order.
- Slack offered "Recent" and "Relevant" as two orders and now shows a few best matches above the recent ones. People
  searching their own data often prefer the date (Dumais et al., "Stuff I've Seen", SIGIR 2003).

## Measured

First trial, 100,000 texts in 120 lists, a word in half of them, statements only: ranking all matches 197 ms before; reading
the texts and records of all candidates 476 ms with the file out of memory, of one page 119 ms. The times of the whole
search follow.
