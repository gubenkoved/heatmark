# Changelog

## 1.4.0 — 2026-12-12

- Customizable columns across all bookmark tables: right-click any column header (or click the
  columns button) to show or hide **URL**, **Folder**, **90 days**, **30d**, **90d**, **Total**,
  **Visited**, **Added** and **Shelves**, drag headers to reorder them, and drag dividers to
  resize (taking space from **Name**, with double-click auto-fit and `Esc` cancel).
- Enabling the **URL** column moves addresses out of **Name** into their own resizable column.
  Widening **Added** or **Visited** switches from relative age to full dates; widening **Folder**
  shows the full path.
- **Tree | Flat** toggle (and `V` shortcut) in **All bookmarks** and every folder view lets you
  list bookmarks flat across subfolders with the **Folder** column and full sorting and filtering.

## 1.3.1 — 2026-12-01

- After archiving, deleting or moving the row under the cursor, the cursor stays in place: on the
  next row, or the one above when the last row went. It no longer jumps back to the top.
- A computer that hasn't archived anything yet now recognizes the Archive folder made on another
  synced computer: synced archives are logged as archived and show in the Archive view.

## 1.3.0 — 2026-12-01

- Reorder bookmarks and folders: drag rows between rows (also across folders, and in the
  sidebar's folder tree), or press `Alt+↑` / `Alt+↓`. **Move to top** and **Move to bottom** are
  in the context menu.
- **Sort contents…** rewrites a folder's order by name, visits, last visit or date added.
- **New bookmark…** adds a bookmark by hand, and **Move to…** can create the destination folder.
- `Ctrl+Z` undoes the last change, up to 50 steps, now including renames and URL edits.
- `Ctrl+C`, `Ctrl+X` and `Ctrl+V` copy, cut and paste bookmarks. Pasting text bookmarks the links
  in it, and a link dropped from a page or the address bar is bookmarked where it lands.
- **Remove extra copies…** in the Duplicates view keeps one bookmark per address; a duplicate's
  menu has **Remove the other copy**.
- Shelves reorder by drag in the sidebar.
- **Open in incognito window** for bookmarks, selections and folders.
- The popup can file the current page: **Bookmark this page in a folder…**.

## 1.2.0 — 2026-11-13

- Sharing is now a choice per shelf: new shelves are Local, and **Share…** on a shelf syncs it
  through Chrome Sync. **Make local copy…** copies a Shared shelf to this computer. This replaces
  the Local or Shared switch in Settings; shelves from both 1.1.0 collections are kept.
- Each Chrome profile chooses its own default pin shelf and the shelves shown in Quick Access
  (the popup and `Ctrl+K`), so a work computer and a home computer can differ on one account.
- Added **Choose a shelf for this page…** and **Pin to shelf…** to the popup.

## 1.1.0 — 2026-11-13

- Added an opt-in Shared shelf collection through Chrome Sync. Local is the default on each device.
- Added a Settings action to copy local shelves into Shared and retry pending shared edits.
- Refreshed the Heatmark icon with a transparent background.

## 1.0.0 — first release

- Manager with a folder tree, a tree table of bookmarks with 90-day visit sparklines, and a
  detail pane.
- Visit counts and last visits from Chrome history, kept long-term; deletions in Chrome history
  are honored.
- `Ctrl+K` palette with fuzzy search ranked by use; the toolbar popup is the same palette.
- Shelves of pinned bookmarks.
- Filter language (`in:`, `host:`, `added:`, `visited:`, `visits:`, `is:`).
- Views: Recent, Frequent, New, Not visited, Stale, Duplicates, Empty folders, Archive.
- Archive, move and delete in bulk, with Undo.
- Activity: a year heatmap and a day-by-day log of visits and every bookmark change, with
  restore for deleted items.
- Context menus everywhere, keyboard navigation throughout, light and dark themes.
- Export and import of everything Heatmark keeps.
