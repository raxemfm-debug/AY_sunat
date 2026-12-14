import { h } from "./dom.js";
import { filterCompanies, sortCompanies } from "./companies.js";

let instance = 0;

/**
 * Selector de empresa activa (patrón combobox + listbox):
 * botón con razón social, RUC y rol; lista con búsqueda por nombre o RUC;
 * teclado: flechas, Inicio/Fin, Enter para elegir, Escape para cerrar.
 */
export function createCompanySelector({ companies, activeId, onSelect }) {
  const id = `empresa-${++instance}`;
  const list = sortCompanies(companies);
  const active = list.find((company) => company.companyId === activeId) ?? list[0];
  const searchable = list.length > 5;

  const summary = (company) => [
    h("span", { class: "company-name" }, company.legalName),
    h("span", { class: "company-meta" }, `RUC ${company.ruc}`, h("span", { class: "role-badge" }, company.roleLabel)),
  ];

  if (list.length <= 1) {
    return h("div", { class: "company-selector single", "aria-label": "Empresa activa" }, active ? summary(active) : "Sin empresa");
  }

  const trigger = h("button", {
    type: "button",
    class: "company-trigger",
    "aria-haspopup": "listbox",
    "aria-expanded": "false",
    "aria-controls": `${id}-panel`,
    "aria-label": `Empresa activa: ${active.legalName}. Cambiar de empresa`,
  }, h("span", { class: "company-summary" }, summary(active)), h("span", { class: "chevron", "aria-hidden": "true" }, "▾"));

  const listbox = h("ul", { class: "company-options", role: "listbox", id: `${id}-list`, "aria-label": "Empresas" });
  const search = searchable
    ? h("input", {
        type: "search",
        class: "company-search",
        placeholder: "Buscar por razón social o RUC",
        "aria-label": "Buscar empresa",
        "aria-controls": `${id}-list`,
        autocomplete: "off",
      })
    : null;
  const empty = h("p", { class: "company-empty", hidden: true }, "Ninguna empresa coincide.");
  const panel = h("div", { class: "company-panel", id: `${id}-panel`, hidden: true },
    h("p", { class: "panel-title" }, `Tus empresas (${list.length})`),
    search, listbox, empty);
  const root = h("div", { class: "company-selector" }, trigger, panel);

  let options = list;
  let highlighted = 0;

  function renderOptions() {
    options = filterCompanies(list, search?.value ?? "");
    listbox.replaceChildren(...options.map((company, index) => h("li", {
      role: "option",
      id: `${id}-opt-${index}`,
      class: index === highlighted ? "highlighted" : undefined,
      "aria-selected": company.companyId === active.companyId ? "true" : "false",
      on: {
        click: () => choose(company),
        mousemove: () => highlight(index),
      },
    }, h("span", { class: "company-summary" }, summary(company)), company.companyId === active.companyId ? h("span", { class: "check", "aria-hidden": "true" }, "✓") : null)));
    empty.hidden = options.length > 0;
    syncActiveDescendant();
  }

  function syncActiveDescendant() {
    const target = search ?? listbox;
    if (options.length > 0) target.setAttribute("aria-activedescendant", `${id}-opt-${highlighted}`);
    else target.removeAttribute("aria-activedescendant");
  }

  function highlight(index) {
    if (options.length === 0) return;
    highlighted = (index + options.length) % options.length;
    [...listbox.children].forEach((node, i) => node.classList.toggle("highlighted", i === highlighted));
    listbox.children[highlighted]?.scrollIntoView({ block: "nearest" });
    syncActiveDescendant();
  }

  function open() {
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    if (search) search.value = "";
    highlighted = Math.max(0, list.findIndex((company) => company.companyId === active.companyId));
    renderOptions();
    if (search) search.focus();
    else {
      listbox.tabIndex = -1;
      listbox.focus();
    }
    document.addEventListener("pointerdown", onOutside, true);
  }

  function close({ focusTrigger = true } = {}) {
    if (panel.hidden) return;
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    if (focusTrigger) trigger.focus();
  }

  function choose(company) {
    close();
    if (company.companyId !== active.companyId) onSelect(company);
  }

  function onOutside(event) {
    if (!root.contains(event.target)) close({ focusTrigger: false });
  }

  function onKey(event) {
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); highlight(highlighted + 1); break;
      case "ArrowUp": event.preventDefault(); highlight(highlighted - 1); break;
      case "Home": if (!search) { event.preventDefault(); highlight(0); } break;
      case "End": if (!search) { event.preventDefault(); highlight(options.length - 1); } break;
      case "Enter": event.preventDefault(); if (options[highlighted]) choose(options[highlighted]); break;
      case "Escape": event.preventDefault(); close(); break;
      case "Tab": close({ focusTrigger: false }); break;
    }
  }

  trigger.addEventListener("click", () => (panel.hidden ? open() : close()));
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && panel.hidden) { event.preventDefault(); open(); }
  });
  panel.addEventListener("keydown", onKey);
  search?.addEventListener("input", () => { highlighted = 0; renderOptions(); });

  return root;
}
