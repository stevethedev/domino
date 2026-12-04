---
"domino": patch
---

When a query is too big to search in full, the Assignee filter's counts on the sites now look each name up on every Jira site, so a person is counted on the sites whose searched tickets didn't show them too (and as none where nobody has the name). The counts are exact across Jira sites, instead of marked +.
