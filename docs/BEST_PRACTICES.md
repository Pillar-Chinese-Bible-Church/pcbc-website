# Website engineering and design checklist

## Content and side effects

- Identify [who owns the change](../README.md#how-changes-go-live). Keep production records out of the local `content/` fixtures. Preserve stable event slugs, service dates and lesson IDs when changing a title.
- For a shared field, trace its editor, preview, validation, public output and existing records. Check the [event contract](../EVENT-CONTRACT.md) before editing an event schema. Hiding a field can be a template-only change.
- Keep the reviewed target, parent revision, media and approval together. For an uncertain result, follow [publication recovery](../PORTAL-PUBLISHING.md#what-publish-does). Subscriber delivery needs a separate decision.
- Exercise contact failures with mocked delivery. Check the [contact guide](../CONTACT-SETUP.md) before changing origins, form scripts or response policies.

## Pages and interactions

- Follow the [page map](../README.md#find-a-page). Put shared rules in the owning module under `lib/`. Reuse the filters in [Eleventy](../eleventy.config.js) and check the [production renderer](../pilot/pages.mjs) for route registration and data availability.
- Use the [existing style sheets](../src/_includes/styles) and check that [styles.njk](../src/styles.njk) includes any new sheet. Keep the shared header and footer usable at narrow widths.
- Check `/?lang=zh-Hans`, `/zh-hant/` and `/en/`. Test language switching on a detail page. Preserve the corresponding route, links and relevant query parameters. Verify explicit Traditional Chinese overrides.
- Check keyboard navigation, visible focus, meaningful image descriptions and accessible control names. Exercise empty results, pending actions and recoverable errors where applicable.
- For time-sensitive UI, test both sides of a boundary in [church time](../lib/locales.js). Check the archive, current shortcut and dated link independently. For a weekly schedule change, compare the home timeline and site footer.

### Loading dynamic content

**Never use a page-wide loading bar for website navigation or component data.** Render the destination page first. Keep its heading, navigation, footer and available content usable while each section fetches what it needs.

- Put a skeleton inside the waiting section. Match the final layout at each screen width, including the number of rows, thumbnail proportions, text lines and actions. Keep known headings, dates and links real. Replace only the pending content.
- Prioritize what visitors can see. The homepage should make no sermon or lesson requests. Load event cards as the section approaches the viewport or immediately on an explicit jump to Events. Load search data on first use.
- Keep existing cards visible when adding more. Show a localized status and mark only the changing region busy. Hide decorative shapes from assistive technology, respect reduced motion and preserve keyboard focus.
- Offer retry in the affected section on failure. Show an empty state only after a successful response confirms it. Preserve working links and a server-rendered fallback without JavaScript.
- Test with the data response held open. Verify that navigation works, the placeholder fits the final content and retry recovers without a page reload. Check all three languages and narrow screens. See the [archive tests](../tests/browser/archive-loading.spec.js) and [event tests](../tests/browser/event-pages.spec.js).

## Verification and documentation

Start with a [focused regression check](../tests/README.md#choose-a-check). For a speed change, compare [measurements](PERFORMANCE.md) under the same conditions. Keep each rule in its owning guide and link to it. Verify the paths, headings and commands you change.

The [source inventory](../google/source-inventory.mjs) counts Markdown under `.agents/` and `docs/` as build inputs. A guide change there can trigger a release. Check the [release rules](../AUTOMATIC-RELEASE.md) before combining documentation with other edits.
