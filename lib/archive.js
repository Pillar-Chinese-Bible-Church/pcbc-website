// Static, shareable archive pages; no browser JavaScript or database query needed.
export function paginateArchive(items, pageSize, archivePath) {
  const count = Math.max(1, Math.ceil(items.length / pageSize));
  const pages = Array.from({ length: count }, (_, index) => ({
    number: index + 1, path: archivePath(index + 1)
  }));
  return pages.map((page, index) => {
    const first = Math.max(0, Math.min(index - 2, count - 5));
    return {
      ...page, pages: pages.slice(first, first + 5), totalPages: count, totalItems: items.length,
      items: items.slice(index * pageSize, (index + 1) * pageSize),
      previous: pages[index - 1] || null, next: pages[index + 1] || null
    };
  });
}
