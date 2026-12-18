/* ==========================================================================
   packages/shell-web/screens/categories.js - the category directory.

   Wave 10: six shelves the mock catalog actually holds, each row naming the
   shelf, counting its titles from the library (a count is counted, never
   claimed), and linking into browse with that genre as the preset.
   ========================================================================== */

export async function renderCategories(ctx) {
  const cats = await ctx.source.getCategories();

  const root = document.createElement('div');
  root.className = 'sc-cats';

  const titleRow = document.createElement('div');
  titleRow.className = 'sc-cats__title-row';
  const brand = document.createElement('sc-brand');
  const title = document.createElement('h1');
  title.className = 'sc-cats__title';
  title.textContent = 'Categories';
  titleRow.append(brand, title);

  const note = document.createElement('p');
  note.className = 'sc-cats__note';
  note.textContent = `Six shelves the mock catalog holds. The count is counted from the library, never claimed.`;

  const list = document.createElement('div');
  list.className = 'sc-cats__list';

  for (const c of cats) {
    const row = document.createElement('div');
    row.className = 'sc-cats__row';

    const body = document.createElement('div');
    body.className = 'sc-cats__body';
    const name = document.createElement('h2');
    name.className = 'sc-cats__name';
    name.textContent = c.name;
    const desc = document.createElement('p');
    desc.className = 'sc-cats__desc';
    desc.textContent = c.desc;
    body.append(name, desc);

    const count = document.createElement('span');
    count.className = 'sc-cats__count';
    count.textContent = `${c.count} title${c.count === 1 ? '' : 's'}`;

    const go = document.createElement('sc-button');
    go.setAttribute('label', 'Browse');
    go.setAttribute('variant', 'line');
    go.setAttribute('aria-label', `Browse ${c.count} ${c.name} titles`);
    go.addEventListener('sc-press', () => ctx.navigate(`#/browse/${encodeURIComponent(c.key)}`));

    row.append(body, count, go);
    list.append(row);
  }

  root.append(titleRow, note, list);
  return root;
}