const normalize = value => value.trim().toLowerCase();
export const dateFilter = label => ({label, type: "date"});
let openPicker;
let nextPickerId = 0;

document.addEventListener("pointerdown", event => {
  if (openPicker && !openPicker.picker.contains(event.target)) openPicker.close();
});

export function createListFilters(table, fields, onChange, getOptions) {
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
    const choices = Object.entries(fields).filter(([key, field]) => !values.has(key) && normalize(field.label ?? field).includes(term));
    options.replaceChildren(...choices.map(([key, field]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = field.label ?? field;
      button.addEventListener("click", () => addField(key, field));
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

  function dateControl(chip, key, label) {
    chip.innerHTML = `<div class="field-date-range" role="group">
      <span class="field-date-label"></span>
      <div class="field-date-inputs">
        <label><span>开始日期</span><input type="date" min="0001-01-01" max="9999-12-31" /></label>
        <label><span>结束日期</span><input type="date" min="0001-01-01" max="9999-12-31" /></label>
      </div>
      <p class="field-date-error" role="status" hidden></p>
    </div>`;
    chip.querySelector(".field-date-range").setAttribute("aria-label", label);
    chip.querySelector(".field-date-label").textContent = label;
    const [start, end] = chip.querySelectorAll("input");
    const error = chip.querySelector(".field-date-error");
    function applyRange() {
      const from = start.value, to = end.value;
      const reversed = from && to && from > to;
      const invalid = reversed || !start.validity.valid || !end.validity.valid;
      error.hidden = !invalid;
      error.textContent = invalid ? (reversed ? "结束日期须在开始日期当天或之后" : "请输入有效日期") : "";
      start.setAttribute("aria-invalid", String(Boolean(invalid)));
      end.setAttribute("aria-invalid", String(Boolean(invalid)));
      if (invalid) return;
      const previous = values.get(key);
      if (previous?.from === from && previous?.to === to) return;
      values.set(key, from || to ? {from, to} : "");
      notify();
    }
    start.addEventListener("input", applyRange);
    end.addEventListener("input", applyRange);
    return {input: start};
  }

  function valueControl(chip, key, label) {
    const listId = `filter-values-${++nextPickerId}`;
    chip.innerHTML = `<div class="field-value-picker"><label><span></span><span class="field-value-input">
        <input type="text" role="combobox" aria-autocomplete="list" aria-controls="${listId}" aria-expanded="false"
          placeholder="选择或输入" maxlength="120" autocomplete="off" /></span></label>
        <div class="field-menu field-value-menu" hidden><div id="${listId}" class="field-options" role="listbox"></div>
          <p class="field-empty" role="status" hidden></p></div></div>`;
    const valuePicker = chip.querySelector(".field-value-picker"), choiceList = chip.querySelector("[role=listbox]");
    const input = chip.querySelector("input");
    const choiceMenu = chip.querySelector(".field-value-menu"), message = choiceMenu.querySelector("p");
    chip.querySelector("label > span").textContent = label;
    choiceList.setAttribute("aria-label", `${label}选项`);

    let controller, optionTimer, active = -1;
    function closeChoices() {
      controller?.abort();
      clearTimeout(optionTimer);
      choiceMenu.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      if (openPicker?.picker === valuePicker) openPicker = undefined;
    }
    function positionChoices() {
      const {left, bottom, top} = valuePicker.getBoundingClientRect();
      choiceMenu.style.left = `${Math.min(0, window.innerWidth - left - choiceMenu.offsetWidth - 12)}px`;
      choiceMenu.classList.toggle("field-menu-up", window.innerHeight - bottom < choiceMenu.offsetHeight && top > window.innerHeight - bottom);
    }
    function selectValue(value) {
      input.value = value;
      values.set(key, {exact: value});
      closeChoices();
      notify(true);
    }
    function choiceStatus(text) {
      message.hidden = !text;
      message.textContent = text;
      positionChoices();
    }
    function showChoices(term, debounce = false) {
      if (openPicker?.picker !== valuePicker) openPicker?.close();
      openPicker = {picker: valuePicker, close: closeChoices};
      controller?.abort();
      clearTimeout(optionTimer);
      const request = controller = new AbortController();
      active = -1;
      input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-expanded", "true");
      choiceMenu.hidden = false;
      choiceList.replaceChildren();
      choiceStatus("正在加载选项…");
      const load = async () => {
        try {
          const {options: choices, more} = await getOptions(key, term, request.signal);
          if (request.signal.aborted) return;
          choiceList.replaceChildren(...choices.map((value, index) => {
            const option = document.createElement("button");
            option.type = "button";
            option.tabIndex = -1;
            option.id = `${listId}-${index}`;
            option.setAttribute("role", "option");
            option.setAttribute("aria-selected", String(values.get(key)?.exact === value));
            option.textContent = value;
            option.addEventListener("mousedown", event => event.preventDefault());
            option.addEventListener("click", () => selectValue(value));
            return option;
          }));
          choiceStatus(choices.length ? (more ? "继续输入以缩小选项范围" : "") : term ? "暂无匹配选项，可用关键词搜索" : "当前没有可选值");
        } catch {
          if (!request.signal.aborted) choiceStatus("选项暂时无法加载，可直接输入搜索");
        }
      };
      if (debounce) optionTimer = setTimeout(load, 160);
      else void load();
    }
    function openChoices() {
      if (choiceMenu.hidden) showChoices(values.get(key)?.exact !== undefined ? "" : input.value.trim());
    }
    function update() {
      const value = input.value.trim();
      if (values.get(key) !== value) {
        values.set(key, value);
        notify();
      }
      showChoices(value, true);
    }
    input.addEventListener("focus", openChoices);
    input.addEventListener("click", openChoices);
    input.addEventListener("input", event => { if (!event.isComposing) update(); });
    input.addEventListener("compositionend", update);
    input.addEventListener("keydown", event => {
      if (event.isComposing) return;
      if (event.key === "Escape" && !choiceMenu.hidden) {
        event.stopPropagation();
        closeChoices();
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (!choiceMenu.hidden && active >= 0) choiceList.children[active].click();
        else { closeChoices(); notify(true); }
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      if (choiceMenu.hidden) { openChoices(); return; }
      const length = choiceList.children.length;
      if (!length) return;
      active = active < 0 ? (event.key === "ArrowDown" ? 0 : length - 1)
        : (active + length + (event.key === "ArrowDown" ? 1 : -1)) % length;
      const option = choiceList.children[active];
      for (const choice of choiceList.children) choice.setAttribute("aria-selected", String(choice === option));
      input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView?.({block: "nearest"});
    });
    valuePicker.addEventListener("focusout", event => {
      if (!valuePicker.contains(event.relatedTarget)) closeChoices();
    });
    return {input, closeChoices};
  }

  function addField(key, field) {
    const label = field.label ?? field;
    const chip = document.createElement("div");
    chip.className = "field-chip";
    values.set(key, "");
    const control = field.type === "date" ? dateControl(chip, key, label) : valueControl(chip, key, label);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "field-remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `移除${label}筛选`);
    remove.addEventListener("click", () => {
      const applied = values.get(key);
      control.closeChoices?.();
      values.delete(key);
      chip.remove();
      clear.hidden = !values.size;
      updateOptions();
      add.focus();
      if (applied) notify(true);
    });
    chip.append(remove);
    chips.append(chip);
    clear.hidden = false;
    close();
    control.input.focus();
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
    if (bar.contains(openPicker?.picker)) openPicker.close();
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
const displayValue = cell => cellValue(cell).trim() || "—";
const cellContains = (cell, filter) => {
  if (typeof filter === "object") {
    if (Object.hasOwn(filter, "exact")) return displayValue(cell) === filter.exact;
    const day = cell.dataset.filterDay;
    return Boolean(day && (!filter.from || day >= filter.from) && (!filter.to || day <= filter.to));
  }
  const term = normalize(filter), value = normalize(displayValue(cell));
  return value.includes(term) || (cell.classList.contains("num") && value.replaceAll(",", "").includes(term));
};

export function updateLocalList(table) {
  if (!localLists.has(table)) {
    const fields = Object.fromEntries(Array.from(table.tHead.rows[0].cells).flatMap((cell, index) => {
      const label = cell.textContent.trim();
      return label && label !== "操作" ? [[index, cell.hasAttribute("data-filter-date") ? dateFilter(label) : label]] : [];
    }));
    const pager = document.createElement("div");
    pager.className = "card-foot list-pager";
    pager.innerHTML = `<span class="muted" role="status"></span><div class="pager">
      <button type="button" class="btn btn-mini">上一页</button><button type="button" class="btn btn-mini">下一页</button></div>`;
    (table.closest(".table-wrap") || table).after(pager);
    const count = pager.querySelector("span"), [prev, next] = pager.querySelectorAll("button");
    const list = {page: 1, rows: []};
    const matches = except => {
      const conditions = Object.entries(filters()).filter(([index]) => index !== except);
      return conditions.length ? list.rows.filter(row => conditions.every(([index, filter]) => cellContains(row.cells[index], filter))) : list.rows;
    };
    const filters = createListFilters(table, fields, () => { list.page = 1; list.render(); }, (index, term) => {
      const options = [...new Set(matches(index).filter(row => cellContains(row.cells[index], term))
        .map(row => displayValue(row.cells[index])))].filter(value => value.length <= 120).sort((a, b) => a.localeCompare(b));
      return {options: options.slice(0, 20), more: options.length > 20};
    });
    list.render = () => {
      const filtered = matches(), hasFilters = Object.keys(filters()).length > 0;
      const pages = Math.ceil(filtered.length / localPageSize);
      list.page = Math.max(1, Math.min(list.page, pages));
      const start = (list.page - 1) * localPageSize;
      const empty = document.createElement("tr");
      empty.innerHTML = `<td class="empty" colspan="${table.tHead.rows[0].cells.length}">暂无匹配记录</td>`;
      table.tBodies[0].replaceChildren(...(filtered.length ? filtered.slice(start, start + localPageSize) : [hasFilters ? empty : list.empty || empty]));
      pager.hidden = list.rows.length <= localPageSize && !hasFilters;
      count.textContent = `共 ${filtered.length} 条 · 第 ${pages ? list.page : 0} / ${pages} 页`;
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
