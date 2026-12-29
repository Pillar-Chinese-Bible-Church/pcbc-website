---
name: website-development
description: Find the owning files, publishing path and tests when planning, editing, debugging or reviewing the PCBC public website, including multilingual content, rendering and Portal integration.
---

# Trace a website change

Start with the [publishing decision](../../../README.md#how-changes-go-live). Distinguish a change to one published record from a change to how the site displays every record. For example, a recurring fellowship time lives in Git, a dated event belongs in the Portal, and the event layout lives in Git.

Use the most specific clue available.

- **Visible text** — Look up [static content](../../../README.md#static-content-in-git) or a UI key under `src/_data/`. A Traditional Chinese label may come from Simplified Chinese through OpenCC. Follow the key into shared includes as well as the page.
- **URL or layout** — Match the path to the [page map](../../../README.md#find-a-page) after removing the language prefix. For a new route, check both the Eleventy permalink and the production renderer’s page list.
- **Stale page or failed approval** — Compare the editorial revision, build and release ID using the [Firestore map](../../../google/README.md#trace-a-publication). Follow the [original approval](../../../PORTAL-PUBLISHING.md#what-publish-does) before considering a retry.
- **Failing check** — Trace the assertion to its fixture and the code that decides the result. Use the [test guide](../../../tests/README.md#choose-a-check) to reproduce it.

Once you know the owner, affected pages and regression check, focus there. Follow [repository requirements](../../../AGENTS.md) for shared contracts and verification. Report what you verified locally, on GitHub or on the live site separately.
