const normalize = value => value.trim().toLowerCase();
let openPicker;

document.addEventListener("pointerdown", event => {
  if (openPicker && !openPicker.picker.contains(event.target)) openPicker.close();
});

export function createListFilters(table, fields, onChange) {
  const bar = document.createElement("div");
  bar.className = "field-filters";
  bar.innerHTML = `<div class="field-picker">
    <button type="button" class="btn field-add" aria-expanded="false">＋ 添加筛选</button>
    <div class="field-menu" hidden>
      <input class="input" type="search" aria-label="搜索字段" placeholder="搜索字段" autocomplete="off" />
      <div class="field-options"></div>
      <p class="field-empty" role="status" hidden></p>
    </div>
  </div><div class="field-chips"></div><button type="button" class="btn btn-mini field-clear" hidden>清除全部</button>`;
  (table.closest(".table-wrap") || table).before(bar);
  const picker = bar.querySelector(".field-picker"), add = bar.querySelector(".field-add");
  const menu = bar.querySelector(".field-menu"), search = menu.querySelector("input");
  const options = menu.querySelector(".field-options"), empty = menu.querySelector(".field-empty");
  const chips = bar.querySelector(".field-chips"), clear = bar.querySelector(".field-clear");
  const values = new Map();
  let timer;

  function notify(immediate = false) {
    clearTimeout(timer);
    if (immediate) onChange();
    else timer = setTimeout(onChange, 240);
  }

  function updateOptions() {
    const term = normalize(search.value);
    const choices = Object.entries(fields).filter(([key, label]) => !values.has(key) && normalize(label).includes(term));
    options.replaceChildren(...choices.map(([key, label]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => addField(key, label));
      return button;
    }));
    empty.hidden = choices.length > 0;
    empty.textContent = values.size === Object.keys(fields).length ? "已添加全部字段" : "没有匹配的字段";
  }

  function close(focus = false) {
    menu.hidden = true;
    add.setAttribute("aria-expanded", "false");
    if (openPicker?.picker === picker) openPicker = undefined;
    if (focus) add.focus();
  }

  function addField(key, label) {
    const chip = document.createElement("div");
    chip.className = "field-chip";
    chip.innerHTML = `<label><span></span><input type="search" placeholder="输入关键词" maxlength="120" autocomplete="off" /></label>
      <button type="button" class="field-remove">×</button>`;
    chip.querySelector("span").textContent = label;
    const input = chip.querySelector("input"), remove = chip.querySelector("button");
    remove.setAttribute("aria-label", `移除${label}筛选`);
    values.set(key, "");
    function update() {
      const value = input.value.trim();
      if (values.get(key) === value) return;
      values.set(key, value);
      notify();
    }
    input.addEventListener("input", event => { if (!event.isComposing) update(); });
    input.addEventListener("compositionend", update);
    input.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) notify(true); });
    remove.addEventListener("click", () => {
      const applied = values.get(key);
      values.delete(key);
      chip.remove();
      clear.hidden = !values.size;
      updateOptions();
      add.focus();
      if (applied) notify(true);
    });
    chips.append(chip);
    clear.hidden = false;
    close();
    input.focus();
  }

  add.addEventListener("click", () => {
    if (!menu.hidden) return close();
    openPicker?.close();
    openPicker = {picker, close};
    search.value = "";
    updateOptions();
    menu.hidden = false;
    add.setAttribute("aria-expanded", "true");
    search.focus();
  });
  search.addEventListener("input", updateOptions);
  search.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); options.firstElementChild?.click(); }
    if (event.key === "ArrowDown") { event.preventDefault(); options.firstElementChild?.focus(); }
  });
  picker.addEventListener("keydown", event => {
    if (event.key !== "Escape" || menu.hidden) return;
    event.stopPropagation();
    close(true);
  });
  picker.addEventListener("focusout", event => {
    if (event.relatedTarget && !picker.contains(event.relatedTarget)) close();
  });
  clear.addEventListener("click", () => {
    values.clear();
    chips.replaceChildren();
    clear.hidden = true;
    add.focus();
    notify(true);
  });

  return () => Object.fromEntries([...values].filter(([, value]) => value));
}

const localLists = new WeakMap();
const localPageSize = 20;
const cellValue = cell => {
  const select = cell.querySelector("select");
  if (select) return select.selectedOptions[0]?.textContent || "";
  return [...cell.childNodes].map(node => node.textContent.trim()).filter(Boolean).join(" ");
};
const cellContains = (cell, term) => {
  const value = normalize(cellValue(cell));
  return value.includes(term) || (cell.classList.contains("num") && value.replaceAll(",", "").includes(term));
};

export function updateLocalList(table) {
  if (!localLists.has(table)) {
    const fields = Object.fromEntries(Array.from(table.tHead.rows[0].cells, (cell, index) => [index, cell.textContent.trim()])
      .filter(([, label]) => label && label !== "操作"));
    const pager = document.createElement("div");
    pager.className = "card-foot list-pager";
    pager.innerHTML = `<span class="muted" role="status"></span><div class="pager">
      <button type="button" class="btn btn-mini">上一页</button><button type="button" class="btn btn-mini">下一页</button></div>`;
    (table.closest(".table-wrap") || table).after(pager);
    const count = pager.querySelector("span"), [prev, next] = pager.querySelectorAll("button");
    const list = {page: 1, rows: []};
    const filters = createListFilters(table, fields, () => { list.page = 1; list.render(); });
    list.render = () => {
      const conditions = Object.entries(filters()).map(([index, value]) => [index, normalize(value)]);
      const matches = conditions.length ? list.rows.filter(row => conditions.every(([index, term]) => cellContains(row.cells[index], term))) : list.rows;
      const pages = Math.ceil(matches.length / localPageSize);
      list.page = Math.max(1, Math.min(list.page, pages));
      const start = (list.page - 1) * localPageSize;
      const empty = document.createElement("tr");
      empty.innerHTML = `<td class="empty" colspan="${table.tHead.rows[0].cells.length}">暂无匹配记录</td>`;
      table.tBodies[0].replaceChildren(...(matches.length ? matches.slice(start, start + localPageSize) : [conditions.length ? empty : list.empty || empty]));
      pager.hidden = list.rows.length <= localPageSize && !conditions.length;
      count.textContent = `共 ${matches.length} 条 · 第 ${pages ? list.page : 0} / ${pages} 页`;
      prev.disabled = list.page <= 1;
      next.disabled = list.page >= pages;
    };
    prev.addEventListener("click", () => { list.page--; list.render(); });
    next.addEventListener("click", () => { list.page++; list.render(); });
    localLists.set(table, list);
  }
  const list = localLists.get(table);
  const rows = Array.from(table.tBodies[0].rows);
  list.empty = rows.find(row => row.cells[0]?.classList.contains("empty"));
  list.rows = rows.filter(row => row !== list.empty);
  list.render();
}
