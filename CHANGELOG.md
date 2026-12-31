# domino

## 0.12.0

### Minor Changes

- [#83](https://github.com/stevethedev/domino/pull/83) [`ef09bb9`](https://github.com/stevethedev/domino/commit/ef09bb972d34a64ea1efeca12492c6acf1389f3b) Thanks [@stevethedev](https://github.com/stevethedev)! - Display filters by reporter, release (GitHub milestone) and project (GitHub repository). GitHub issues get their priority, story points and due date from the organization's Priority, Effort and Target date issue fields, so they sort, filter and land on the timeline like Jira tickets.

## 0.11.0

### Minor Changes

- [#81](https://github.com/stevethedev/domino/pull/81) [`c0052fd`](https://github.com/stevethedev/domino/commit/c0052fd7b503ef627c920a6621a3186d90502766) Thanks [@stevethedev](https://github.com/stevethedev)! - Sub-issues nest under their parents. In the Timeline, a GitHub sub-issue (at any depth) or a Jira child sits indented under its parent's row when both are in the same lane, and a parent's chevron (or − and + on the row) folds its sub-issues into its row, which then also shows when they happen. In the Graph, a parent card's ⊖ (or −) folds its sub-issues into it, with their progress, blocked and aging counts and combined links; activating the folded card shows them again. Folds are shared by both views, remembered between launches, and saved with views.

## 0.10.0

### Minor Changes

- [#77](https://github.com/stevethedev/domino/pull/77) [`9c1b5e4`](https://github.com/stevethedev/domino/commit/9c1b5e4fb9b890e6eb7fac3dff099f21904542da) Thanks [@stevethedev](https://github.com/stevethedev)! - GitHub issues show their native status (Backlog, Todo, In progress, In review, Done, Not planned, Duplicate, or a repository's own), in the matching category, and the status filter offers GitHub's default statuses. An issue closed as a duplicate with no status now reads Duplicate. On an Enterprise Server without issue statuses, Domino asks again without them and keeps to Open and Closed. On github.com, the Display filters count tickets by status exactly using GitHub's `status:` search.

## 0.9.0

### Minor Changes

- [#59](https://github.com/stevethedev/domino/pull/59) [`48b2d49`](https://github.com/stevethedev/domino/commit/48b2d495c89bd08bda1eb09be76925df81b0cacb) Thanks [@stevethedev](https://github.com/stevethedev)! - The ticket limit is now a setting. Settings → Limits sets how many tickets a scope may show (300 by default) and how far each site is searched when a query has more. A query over the limit now says how many tickets it matches ("Too many tickets: 1,240 match") instead of "301+", and links to the setting.

- [#60](https://github.com/stevethedev/domino/pull/60) [`1488a1b`](https://github.com/stevethedev/domino/commit/1488a1b521b2e1fac4b1c5c2bf3bfc0536528f2c) Thanks [@stevethedev](https://github.com/stevethedev)! - A query with too many tickets can now be narrowed with the Display filters. While it's over the limit, the filters list and count every ticket the query matched; once they bring it under, **Load these** loads just the tickets they show. A query loaded this way says so in the filter panel, with a way to load the whole query again, and saved views keep it.

- [#61](https://github.com/stevethedev/domino/pull/61) [`c5e7424`](https://github.com/stevethedev/domino/commit/c5e7424f545f11afdeded42240f17dc8ccb7a3b2) Thanks [@stevethedev](https://github.com/stevethedev)! - A query loaded with filters now asks each site to leave out what they hide, where its search can say so exactly, so a query too big to count can come back small enough to narrow ("Search again with the filters"). The query editor shows about how many tickets each site matches as you type, and says when that's more than Domino shows. A query with more tickets than were searched gives the sites' estimate ("about 14,200 match"), not just "more than".

### Patch Changes

- [#69](https://github.com/stevethedev/domino/pull/69) [`2e07f7d`](https://github.com/stevethedev/domino/commit/2e07f7d711b9d7cd0ffa530f9667fca6073f2f31) Thanks [@stevethedev](https://github.com/stevethedev)! - When a query is too big to search in full, a filter menu with more than 40 values now counts past the first 40 on the sites: those one by one, the rest in groups within 40 more searches, so the many values with no tickets (such as people who could be assigned but aren't) are usually settled and left out.

- [#64](https://github.com/stevethedev/domino/pull/64) [`40a74bd`](https://github.com/stevethedev/domino/commit/40a74bd55f037cfe0245434d746e874362d887fc) Thanks [@stevethedev](https://github.com/stevethedev)! - When a query is too big to search in full, the Display filters now count their values on the sites, for the whole query: the status pills right away, and each menu when you open it. Values a site can't count exactly keep the count from the tickets searched.

- [#68](https://github.com/stevethedev/domino/pull/68) [`d53f162`](https://github.com/stevethedev/domino/commit/d53f162d59d0c2c3cab79c3d3cbce5686b43cae7) Thanks [@stevethedev](https://github.com/stevethedev)! - When a query is too big to search in full, the Assignee filter now also lists who the Jira sites say can be assigned the query's projects, including projects the query names but the tickets searched didn't reach. Once the menu is counted on the sites, anyone with no tickets in the query is left out.

- [#67](https://github.com/stevethedev/domino/pull/67) [`aa3449b`](https://github.com/stevethedev/domino/commit/aa3449bb2bda28c5d43772edd613c3311e98ed00) Thanks [@stevethedev](https://github.com/stevethedev)! - When a query is too big to search in full, the Assignee filter's counts on the sites now look each name up on every Jira site, so a person is counted on the sites whose searched tickets didn't show them too (and as none where nobody has the name). The counts are exact across Jira sites, instead of marked +.

- [#65](https://github.com/stevethedev/domino/pull/65) [`b41627c`](https://github.com/stevethedev/domino/commit/b41627c5d831e7469c35008c586c7e1069048d2d) Thanks [@stevethedev](https://github.com/stevethedev)! - In the Display filters, a count the sites couldn't give in full for the whole query is now marked + (as in "9+"): it's at least that many, with the tickets searched standing in for a site that couldn't count, so there may be more.

- [#71](https://github.com/stevethedev/domino/pull/71) [`28c97c6`](https://github.com/stevethedev/domino/commit/28c97c604d6d8892f088a33ba956aa7f9a385918) Thanks [@stevethedev](https://github.com/stevethedev)! - While loading with filters looks up the hidden assignees first, its button says "Looking up hidden assignees…" and ignores further clicks.

- [#70](https://github.com/stevethedev/domino/pull/70) [`c1988c0`](https://github.com/stevethedev/domino/commit/c1988c0e426abf388a166f38fa1a9144365fbcd2) Thanks [@stevethedev](https://github.com/stevethedev)! - Loading with filters now looks each hidden assignee up on every Jira site, so a site's search leaves out their tickets even when no ticket Domino has seen showed their account there.

- [#62](https://github.com/stevethedev/domino/pull/62) [`1f1bca3`](https://github.com/stevethedev/domino/commit/1f1bca370a3970730d25e1e6f4fbe463690a989b) Thanks [@stevethedev](https://github.com/stevethedev)! - Hiding assignees in a query's filters now leaves their tickets out of each Jira site's search too, so "Search again with the filters" can bring a big query under the limit by assignee. GitHub assignees are still filtered by Domino, since a GitHub ticket can have several.

- [#63](https://github.com/stevethedev/domino/pull/63) [`16acab0`](https://github.com/stevethedev/domino/commit/16acab0b954ee0c5f4fac112ab08892aeceae5c1) Thanks [@stevethedev](https://github.com/stevethedev)! - When a query is too big to search in full, the Display filters now also list the issue types, statuses and priorities the sites have for its projects, not just the ones on the tickets searched, so you can hide them before loading. Values none of the searched tickets have show "–" instead of a count.

- [#75](https://github.com/stevethedev/domino/pull/75) [`3f159ed`](https://github.com/stevethedev/domino/commit/3f159ed0ee614e56678ceb44dfc9f01399d457f2) Thanks [@stevethedev](https://github.com/stevethedev)! - In the Display filters, the tooltip on a count shown as – now says what it means: none of the tickets searched have that value, and the sites haven't given a count for it.

## 0.8.0

### Minor Changes

- [#44](https://github.com/stevethedev/domino/pull/44) [`2591e6e`](https://github.com/stevethedev/domino/commit/2591e6e296e22f6ec4cff83c5897460a99cdf00c) Thanks [@stevethedev](https://github.com/stevethedev)! - The timeline is one Tab stop, like the graph: Tab reaches it once and comes back to where you were. ↑ and ↓ move through its tickets and lane headers in order, Home and End go to the ends, and Page Up and Page Down jump a screen. On a lane header, ← folds the lane and → unfolds it; on a ticket, ← and → still follow its blocking links. Both Legends now list these keys.

### Patch Changes

- [#46](https://github.com/stevethedev/domino/pull/46) [`8a64818`](https://github.com/stevethedev/domino/commit/8a64818f183cd767625156c990f0856bc7ae2b11) Thanks [@stevethedev](https://github.com/stevethedev)! - Screen readers now hear messages reliably as they appear: notices, filter counts, and the canvas's own messages, including while Settings is open. A notice with Undo stays until you dismiss it, so there's always time to reach it, and a failure to show the settings file is reported in its banner, not in a passing notice.

- [#51](https://github.com/stevethedev/domino/pull/51) [`f8f90f5`](https://github.com/stevethedev/domino/commit/f8f90f54f5def1c769408ba4e4121801f629672d) Thanks [@stevethedev](https://github.com/stevethedev)! - Banners no longer pile up at the top of the window: the most urgent one shows, with "+N more" to see the rest, and dismissing one brings up the next. Screen readers hear each banner once, when it shows, instead of again whenever it changes.

- [#46](https://github.com/stevethedev/domino/pull/46) [`13e6855`](https://github.com/stevethedev/domino/commit/13e68553f1adfdb48b4c00e9acae63e304de8246) Thanks [@stevethedev](https://github.com/stevethedev)! - Every "are you sure?" now works the same way: it asks in place, puts focus on the safe choice (removing a site no longer lands on Remove), and Esc backs out without closing anything else. A settings form with mistakes says once what needs fixing, field by field, instead of announcing each field separately.

- [#46](https://github.com/stevethedev/domino/pull/46) [`f0289c1`](https://github.com/stevethedev/domino/commit/f0289c1616a0555ed9451f3dcf6c1b441a56f19b) Thanks [@stevethedev](https://github.com/stevethedev)! - Focus comes back where you were. Closing the details panel returns to the issue it was showing, or, if that's hidden now, to what opened the panel or the view's Tab stop. Finding an issue that's filtered out or inside a folded epic focuses it as soon as it's drawn, instead of after a fixed wait. "Keep editing" in Settings and "Keep" on a saved view go back to the button you pressed.

- [#46](https://github.com/stevethedev/domino/pull/46) [`36c0242`](https://github.com/stevethedev/domino/commit/36c0242173775d530a65c889fe233f75622fc3c8) Thanks [@stevethedev](https://github.com/stevethedev)! - Menus close when you Tab out of them, and the sidebar's filter menus open in place instead of being cut off by the sidebar. In Find, the first Esc closes the list and keeps what you typed, and the second takes you back to where you were. Screen readers hear how many tickets match as you type.

- [#53](https://github.com/stevethedev/domino/pull/53) [`24f9239`](https://github.com/stevethedev/domino/commit/24f92392bbfb052c1c243db7b424baaa2dae2929) Thanks [@stevethedev](https://github.com/stevethedev)! - Connections to Jira and GitHub no longer trust certificates from the distrusted emSign intermediates (RUSTSEC-2026-0381, RUSTSEC-2026-0382, RUSTSEC-2026-0383). On Windows, in-app updates unpack with a fixed version of the zip library. The old one could be tricked by a crafted update archive into overwriting files, running out of memory, or skipping an integrity check (GHSA-m665-v7pm-7grj, GHSA-q7v9-x93c-xqv3, GHSA-8hxf-qr8p-62x4).

## 0.7.0

### Minor Changes

- [#37](https://github.com/stevethedev/domino/pull/37) [`04bb4dc`](https://github.com/stevethedev/domino/commit/04bb4dc05973a3358157032efd2502092b37c374) Thanks [@stevethedev](https://github.com/stevethedev)! - "Since you last looked" now reports a status move within a category, like In Progress to In Review (or a pull request turning Approved), not only moves between To Do, In Progress and Done. A scope marked seen before this update compares categories only until it's marked seen again.

- [#39](https://github.com/stevethedev/domino/pull/39) [`4df4f2a`](https://github.com/stevethedev/domino/commit/4df4f2a650fd5346990ce21a7e2004c8c3d598ab) Thanks [@stevethedev](https://github.com/stevethedev)! - The graph opens at a zoom you can read. When the whole scope won't fit readably, it shows your tickets and what blocks them (or the ticket that unblocks the most), says so, and offers Show all. The query opens into a wider editor that shows what each site will run, lists the presets and loads on Enter. Sidebar sections with nothing to show take one line, and long release names no longer push release cards past the sidebar.

- [#36](https://github.com/stevethedev/domino/pull/36) [`33fe237`](https://github.com/stevethedev/domino/commit/33fe23722feb3e2699e24905e8b5ea50e5451cf3) Thanks [@stevethedev](https://github.com/stevethedev)! - The Display panel's new **Status** menu hides tickets by individual status (like "In Review" or "Approved"), not only by category; statuses are listed by category, most common first, and a status name hides on every site that uses it. Saved views keep the setting.

- [#32](https://github.com/stevethedev/domino/pull/32) [`e8161f1`](https://github.com/stevethedev/domino/commit/e8161f13b23eeb11f0a56916f5a044a095aea307) Thanks [@stevethedev](https://github.com/stevethedev)! - GitHub pull requests now show whether they're approved: an open pull request's status reads **Approved** or **Needs changes** instead of **In review**, from the base branch's review rules or, without them, the reviewers' latest verdicts.

- [#42](https://github.com/stevethedev/domino/pull/42) [`8430070`](https://github.com/stevethedev/domino/commit/8430070a0e10f20ca452fd0cc3b54980546945cf) Thanks [@stevethedev](https://github.com/stevethedev)! - Group by now offers Release / milestone: one lane per Jira fix version or GitHub milestone, in the Graph and the Timeline. A milestone and a version with the same name share a lane, as do same-named milestones in different repositories. An issue planned for several releases goes in the next unreleased one, and issues with none go under "No release".

- [#43](https://github.com/stevethedev/domino/pull/43) [`a50a1de`](https://github.com/stevethedev/domino/commit/a50a1de1880aa0212bf1660739800a6d1e7bde91) Thanks [@stevethedev](https://github.com/stevethedev)! - Field explanations no longer need a mouse hover. An ⓘ next to Sort by, Hide implied links, Whose tickets and the timeline's Unstarted from, Days / point and Unpointed opens the explanation on click, Enter or Space, and screen readers hear it with the field. When Domino can't tell who you are on a site, the ⓘ shows why. The Legends now say what each ticket-type letter means, and the Timeline Legend explains the over/under estimate badge.

- [#30](https://github.com/stevethedev/domino/pull/30) [`d2f27b1`](https://github.com/stevethedev/domino/commit/d2f27b1bcf6b223eceb7326de67e222174ffb2e7) Thanks [@stevethedev](https://github.com/stevethedev)! - Several sites can now share one GitHub or Jira address, so it can be split into segments: one site per org, repo or project, each with its own filter, colour and token. A linked ticket outside one site's filter loads on the site at that address whose filter covers it, as a cross-site link, and Settings warns when two such sites' filters could match the same tickets.

- [#41](https://github.com/stevethedev/domino/pull/41) [`84ee170`](https://github.com/stevethedev/domino/commit/84ee170cb931bb4e86024137090a0ea62876cfd7) Thanks [@stevethedev](https://github.com/stevethedev)! - Selected and focused tickets now look different: focus is the outside ring, and the ticket open in the details panel gets a tint and an inside edge. Faded and outside-scope tickets keep readable text instead of fading it, and links outside a highlight stay faintly visible. Critical-path tickets say "Critical" on timeline rows, highlighted cards and in the details panel. Inputs, selects and menu buttons have edges you can see, and several colors were adjusted to meet contrast guidelines (the Story icon, links and the epic icon in dark mode, and "connected" in Settings). Windows High Contrast now marks the active view, pressed filters and the selected ticket.

### Patch Changes

- [#35](https://github.com/stevethedev/domino/pull/35) [`c20be3c`](https://github.com/stevethedev/domino/commit/c20be3c3bd729e5039c17189f85a40bb10b36155) Thanks [@stevethedev](https://github.com/stevethedev)! - Zoomed-out cards no longer clip their bottom row. The status shows with one badge and a "+N" for the rest, badges show their icon and number only ("⚠ 2", "19d", full text in their tooltips), and a very long status name shortens with an ellipsis instead of pushing a badge out of the card.

- [#33](https://github.com/stevethedev/domino/pull/33) [`375f049`](https://github.com/stevethedev/domino/commit/375f0494473eff88215c06ce04a1baa741466ce9) Thanks [@stevethedev](https://github.com/stevethedev)! - Long GitHub keys no longer push a card's status and site badge past its edge: the repository part shortens with an ellipsis (the full key shows on hover), and the issue number always shows.

- [#34](https://github.com/stevethedev/domino/pull/34) [`652fd5d`](https://github.com/stevethedev/domino/commit/652fd5d9174ce0dbca34b4b896dde63ffe92e16d) Thanks [@stevethedev](https://github.com/stevethedev)! - Changing the filter of a site that isn't selected now reloads the graph when it changes where links load: on an address several sites share, a linked ticket loads on the site whose filter covers it, so a ticket that newly falls to a selected site no longer stays a placeholder until the next refresh.

- [#38](https://github.com/stevethedev/domino/pull/38) [`de3bd7f`](https://github.com/stevethedev/domino/commit/de3bd7faf26f018850b74225fc48e82d9074b836) Thanks [@stevethedev](https://github.com/stevethedev)! - With GitHub split into sites per org or repo, a link to an issue by its renamed repo's old URL (from a Jira ticket, say) now loads the issue on the site that covers its new name and connects to it, instead of leaving a placeholder.

## 0.6.0

### Minor Changes

- [#28](https://github.com/stevethedev/domino/pull/28) [`4ed83fa`](https://github.com/stevethedev/domino/commit/4ed83fa6043d161a1b584ee5d4a6a738617aa54e) Thanks [@stevethedev](https://github.com/stevethedev)! - - Stacked GitHub pull requests link as blocked by the open pull request whose branch they build on.

### Patch Changes

- [#27](https://github.com/stevethedev/domino/pull/27) [`d33b17f`](https://github.com/stevethedev/domino/commit/d33b17ffbbe5f28cc0333f4c80cd69f62e52d5e0) Thanks [@stevethedev](https://github.com/stevethedev)! - When a GitHub search limited to a repository or owner finds nothing, a banner now says the token may not be able to see it (a classic token needs the repo scope and SSO authorization for the org; a fine-grained one needs access to the repository), since GitHub leaves those results out without an error.

## 0.5.0

### Minor Changes

- [#22](https://github.com/stevethedev/domino/pull/22) [`86840ec`](https://github.com/stevethedev/domino/commit/86840ec8359f9ec893b7a4a4b6ef0a040e117e93) Thanks [@stevethedev](https://github.com/stevethedev)! - - GitHub issues and pull requests load alongside Jira tickets: add a GitHub site (github.com or GitHub Enterprise Server) with a personal access token.
  - Sub-issues group like epics; blocked-by, closing pull requests and mentions become links; Jira remote links to GitHub and Jira URLs in GitHub descriptions connect the two.
  - With a GitHub site selected, the top bar has a GitHub search box next to the JQL one.

### Patch Changes

- [#20](https://github.com/stevethedev/domino/pull/20) [`695545a`](https://github.com/stevethedev/domino/commit/695545a85fee2f172761c3e6955c56fcbf860402) Thanks [@stevethedev](https://github.com/stevethedev)! - - Saving a secret no longer writes its keychain name to the log.

## 0.4.0

### Minor Changes

- [#12](https://github.com/stevethedev/domino/pull/12) [`339d7b5`](https://github.com/stevethedev/domino/commit/339d7b53c88bad16f4fc1f829911a66b4151b467) Thanks [@stevethedev](https://github.com/stevethedev)! - The details panel shows the ticket's description, with its formatting (headings, lists, code, tables, links, mentions). It's fetched when you open the ticket, so loads stay small; long descriptions are clipped until **Show more**, and images and attachments show a placeholder pointing you to Jira. Long ticket titles in the panel now wrap instead of being cut off.

- [#7](https://github.com/stevethedev/domino/pull/7) [`4503195`](https://github.com/stevethedev/domino/commit/45031954abf02a4ff040624f8fab8457b2a4f729) Thanks [@stevethedev](https://github.com/stevethedev)! - **Tickets stay on screen while loading.** A load no longer blanks the screen:

  - The last tickets for a scope show right away, from this session or from an encrypted cache of your 12 most recent scopes, with an **Updating…** note and each site's progress.
  - Switching to a new scope fades the old tickets until the new ones arrive; the first load shows a loading message instead of an empty canvas.
  - A site that fails to load keeps its last tickets, and the sidebar says how old they are.
  - Same-scope updates keep your pan and zoom, and saving Settings without changing a site no longer reloads. A new API token or Atlassian sign-in loads the scope again and forgets that site's old tickets.
  - **Settings → Cached tickets** explains and clears the cache, and says so if the key couldn't be replaced.
  - `DOMINO_CACHE_KEY` is now reserved: a site can't use it as its token's `secretRef`.

- [#10](https://github.com/stevethedev/domino/pull/10) [`84323a7`](https://github.com/stevethedev/domino/commit/84323a72264dfa6de678a1840bfa4675f915179b) Thanks [@stevethedev](https://github.com/stevethedev)! - **Sort tickets.** **Display → Sort by** orders tickets by priority, status, key, assignee, story points, due date, forecast finish, how much they unblock, how many blockers they have, or release:

  - In the graph, each column follows the sort; in the timeline, rows do. Lanes follow their first ticket.
  - The order is spelled out beside the choice ("Most severe first") and reverses with a click.
  - A "Sorted by …" chip shows while a sort is on; its ✕ goes back to the natural order.
  - The sort is remembered between launches and in saved views, and cards slide to their new places.

### Patch Changes

- [#16](https://github.com/stevethedev/domino/pull/16) [`cb1cece`](https://github.com/stevethedev/domino/commit/cb1cece58032d725e12abbc9aff7a0f27ecc251b) Thanks [@stevethedev](https://github.com/stevethedev)! - Accessibility and consistency:

  - **Contrast:** text on coloured backgrounds in dark mode, and error text, now pass WCAG AA contrast.
  - **Focus:** it goes somewhere sensible after applying a saved view or removing a site.
  - **Keys:** g / t no longer switch views from inside a dialog or menu.
  - **Reduced motion:** Settings' scrolling respects it.
  - **Depth field:** it keeps what you type (clearing it to type 3 no longer gives 13).
  - **Views button:** its accessible name starts with its visible label.
  - **Wording:** the app says "ticket" everywhere, matching the README.

- [#14](https://github.com/stevethedev/domino/pull/14) [`9e7eed0`](https://github.com/stevethedev/domino/commit/9e7eed0570286c866071201695d0e3579c863d80) Thanks [@stevethedev](https://github.com/stevethedev)! - Graph and sidebar fixes:

  - **Stuck states:** the "changed" highlight can't get stuck dimming every card. When the Display filters hide everything, both views say so, with **Clear filters**.
  - **Esc** closes the details panel, or else clears the highlight, from anywhere on the canvas.
  - **Filtered-out tickets:** jumping to one says the filters were cleared, with **Undo**. The details panel says when its ticket is hidden, and why.
  - **Details drawer:** it no longer covers the graph's Export menu or minimap, or the end of the timeline toolbar.
  - **Your view:** changing filters, folds or the sort keeps your pan and zoom. Only a new scope or grouping re-fits.
  - **Keyboard:** the graph is a single Tab stop, and the arrow keys move between cards. A card reached by keyboard is brought into view, even from under the details drawer.
  - **Menus:** the Type, Assignee and Priority filter menus close on Esc or a click elsewhere.
  - **At a glance:** with filters on, each tile says how many of its tickets are shown. Tiles with nothing to highlight are disabled.
  - **Blocking cycles** get a ⟲ badge on their cards and a marker on their arrows, not just red, and highlights no longer fade them. The Aging highlight no longer uses the cycle red.
  - **Epic lanes:** names fit beside **Collapse** (full name on hover), and clicking one shows the epic's details.
  - **Zoomed-out cards** show a "+N" instead of cutting badges off. Clearing the sort or filters keeps keyboard focus.

- [#11](https://github.com/stevethedev/domino/pull/11) [`c0fbd21`](https://github.com/stevethedev/domino/commit/c0fbd217e8b8f3305e1042305a8121a35c0a2907) Thanks [@stevethedev](https://github.com/stevethedev)! - While a sort is on, graph cards no longer slide when data refreshes or status history arrives; only changing the sort animates them. Timeline arrows now hide only while rows are actually moving, so a refresh that leaves every row in place doesn't blink them.

- [#15](https://github.com/stevethedev/domino/pull/15) [`8b04aad`](https://github.com/stevethedev/domino/commit/8b04aadf8bca9d6295d902e94465a18ec6e2aeaf) Thanks [@stevethedev](https://github.com/stevethedev)! - Timeline fixes:

  - **Done tickets with no status history**, which includes every Done ticket while history loads, sit on their resolved day. They used to be drawn as future work that pushed back everything they block.
  - **The axis** names the month (day scale) and the year (week scale), in your language.
  - **Due dates (◆)** are no longer hidden under the badge beside the bar.
  - **The badge** says "+3d over estimate" instead of "late", with a tooltip, because it measures the estimate, not the due date. The counts say "over estimate" too.
  - **A folded lane** draws its tickets' span as one bar and keeps its arrows.
  - **The legend** matches what's drawn. With the timeline open, the sidebar's Legend explains every mark, and an arrow whose ticket started before its blocker finished is dotted.
  - **Scrolling:** the chart opens on today, keeps your place when you change scale, and has a **Today** button. Moving to a ticket brings its bar into view sideways as well.
  - **Settings:** Days / point and Unpointed explain themselves.
  - **Rows and the Today flag:** a selected critical row keeps both marks, and the Today flag no longer covers today's date.

- [#13](https://github.com/stevethedev/domino/pull/13) [`f7d9d4e`](https://github.com/stevethedev/domino/commit/f7d9d4e104765a3f4e4c67111cf242600316600a) Thanks [@stevethedev](https://github.com/stevethedev)! - Fewer dead ends and silent losses:

  - A settings file that can't be read no longer stops Domino from opening. It starts without sites, explains the problem, and offers **Reload file**, **Show file** and **Open Settings**.
  - Saved views are never dropped to make room (the limit is now 100). Saving past the limit explains why, imports say what they added, replaced or skipped, and deleting a view asks first.
  - Applying a view that uses sites you don't have applies what it can and says what it couldn't, instead of blanking the canvas.
  - When a site fails to update, the error banner says why (an expired token, for example), with **Retry** and **Open Settings**. It no longer repeats the site's name.
  - A scope that fails to load no longer leaves "Loading…" up over faded tickets; it says what failed, with **Retry**.
  - Settings asks before throwing away an edited site form. Adding a site saves its token first, so a keychain failure can be retried. Old errors no longer reappear.
  - An Atlassian sign-in can be cancelled, and **Disconnect** asks first, naming the sites it affects.
  - Canvas messages offer **Open Settings** or **Retry** buttons.

- [#18](https://github.com/stevethedev/domino/pull/18) [`7810ae2`](https://github.com/stevethedev/domino/commit/7810ae210f3f9e0f44702de4dab734435710a7e7) Thanks [@stevethedev](https://github.com/stevethedev)! - - A settings file that can't be read can now be set aside with **Start fresh**: it's kept beside it as `domino.config.broken.json` (or `-2`, `-3`… if earlier ones are there; Domino says which), and Domino starts with no sites.
  - A folded epic shows the ⟲ Cycle badge when any of its tickets is in a blocking cycle.
  - Several tickets in a folded timeline lane linked to the same ticket now draw one arrow instead of overlapping ones.

## 0.3.0

### Minor Changes

- [#5](https://github.com/stevethedev/domino/pull/5) [`3c4dc54`](https://github.com/stevethedev/domino/commit/3c4dc5435ec44b4b31eb20b7453c5f3c31efd12e) Thanks [@stevethedev](https://github.com/stevethedev)! - **Ticket priority:** cards show each ticket's Jira priority by its key, the details panel lists it, and Display can hide tickets by priority (including those with none). Saved views remember the priority filter.

## 0.2.0

### Minor Changes

- [`b8aa123`](https://github.com/stevethedev/domino/commit/b8aa1238480a55393e82864770c00445071d039a) Thanks [@stevethedev](https://github.com/stevethedev)! - Filters, details, releases, sharing and in-app updates.

  - **In-app updates:** Domino checks for new releases and offers to install them (Settings → App version). Updates are signed and verified before they install.
  - **Issue filters:** hide issues by status, type or assignee without reloading.
  - **Issue details panel:** click a card or row to see status, people, dates, links and status history without leaving the app.
  - **Hide implied links:** a blocking link that a longer drawn chain already implies is hidden (on by default).
  - **Unblocked notifications:** an optional desktop notification when your own work is unblocked.
  - **Share and export:** copy the graph or timeline as an image, save it as PNG or SVG, and export or import saved views as a file.
  - **Keyboard traversal:** arrow keys follow blocking links between cards and rows, with a preview of where they lead.
  - **Release markers:** Jira fix versions appear on the timeline, with issues forecast to miss their release flagged and a Releases section in the sidebar.
  - **Folding epics:** when grouped by epic, collapse an epic's lane into a summary card, in both views. This replaces the Epic map switch, and saved views remember the folds.
  - A consistent visual design, timeline rows that never overflow, and one badge style everywhere.
