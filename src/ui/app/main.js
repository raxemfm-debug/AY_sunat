import { api, ApiClientError, getToken, setToken } from "./api.js";
import { readStoredCompany, resolveActiveCompany, storeActiveCompany } from "./companies.js";
import { createCompanySelector } from "./company-selector.js";
import { createCompanyForm } from "./company-settings.js";
import { renderPrintingSettings } from "./printing-settings.js";
import { renderSeriesSettings } from "./series-settings.js";
import { renderEmission } from "./emission.js";
import { renderDocuments } from "./documents.js";
import { renderSunatQueue } from "./sunat-queue.js";
import { renderDailySummaries } from "./daily-summaries.js";
import { renderPurchases } from "./purchases.js";
import { renderSire } from "./sire.js";
import { renderAccountingBooks } from "./accounting-books.js";
import { renderMonthlyClose } from "./monthly-close.js";
import { renderAnnualClose } from "./annual-close.js";
import { renderCredentialsSettings } from "./credentials-settings.js";
import { renderMembersSettings } from "./members-settings.js";
import { clear, h } from "./dom.js";
import { canAccess, findNavItem, firstAllowedPath, visibleNavigation } from "./navigation.js";
import { companyHref, COMPANIES_HREF, LOGIN_HREF, NEW_COMPANY_HREF, parseHash } from "./router.js";

const REGIMES = { RMT: "Régimen MYPE Tributario", RER: "Régimen Especial", RG: "Régimen General", NRUS: "Nuevo RUS" };

const root = document.getElementById("app");
/** @type {{ user: any, companies: any[] } | null} */
let session = null;
let notice = null;
let renderToken = 0;
/** Pantalla con cambios sin guardar: se pide confirmación antes de salir. */
let unsavedChanges = false;
let currentHash = location.hash;
const LEAVE_MESSAGE = "Tienes cambios sin guardar. ¿Salir sin guardarlos?";

function setUnsaved(value) {
  unsavedChanges = value;
}

function confirmLeave() {
  if (!unsavedChanges) return true;
  if (!window.confirm(LEAVE_MESSAGE)) return false;
  unsavedChanges = false;
  return true;
}

function go(href, { replace = false } = {}) {
  if (location.hash === href) return void render();
  if (replace) history.replaceState(null, "", href);
  else location.hash = href;
  if (replace) render();
}

async function loadSession() {
  if (!getToken()) return null;
  try {
    const me = await api("/api/auth/me");
    return { user: me.user, companies: me.companies ?? [] };
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401) return null;
    throw error;
  }
}

function setTitle(text) {
  document.title = text ? `${text} · AYSunat` : "AYSunat";
}

// ---------- Inicio de sesión ----------

function renderLogin(message) {
  setTitle("Iniciar sesión");
  const error = h("p", { class: "form-error", role: "alert", hidden: !message }, message ?? "");
  const email = h("input", { id: "login-email", type: "email", name: "email", autocomplete: "username", required: true, maxlength: 254 });
  const password = h("input", { id: "login-password", type: "password", name: "password", autocomplete: "current-password", required: true });
  const submit = h("button", { type: "submit", class: "btn primary" }, "Ingresar");

  const form = h("form", {
    class: "login-card",
    novalidate: true,
    on: {
      submit: async (event) => {
        event.preventDefault();
        error.hidden = true;
        if (!email.value.trim() || !password.value) {
          error.textContent = "Ingresa tu correo y contraseña.";
          error.hidden = false;
          return;
        }
        submit.disabled = true;
        submit.textContent = "Ingresando…";
        try {
          const result = await api("/api/auth/login", { method: "POST", body: { email: email.value.trim(), password: password.value } });
          setToken(result.token);
          session = await loadSession();
          go(COMPANIES_HREF, { replace: true });
        } catch (failure) {
          password.value = "";
          error.textContent = failure instanceof ApiClientError && failure.status === 429 && failure.retryAfter
            ? `${failure.message} Espera unos ${Math.ceil(failure.retryAfter / 60)} min.`
            : failure.message;
          error.hidden = false;
          submit.disabled = false;
          submit.textContent = "Ingresar";
          password.focus();
        }
      },
    },
  },
    h("div", { class: "brand large" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "AY"), "AYSunat"),
    h("h1", {}, "Iniciar sesión"),
    h("p", { class: "muted" }, "Facturación electrónica, compras y contabilidad."),
    error,
    h("label", { for: "login-email" }, "Correo"), email,
    h("label", { for: "login-password" }, "Contraseña"), password,
    submit,
  );
  root.replaceChildren(h("main", { class: "login-page" }, form));
  email.focus();
}

// ---------- Estructura principal ----------

function renderShell(company, currentPath) {
  const sections = visibleNavigation(company?.permissions ?? []);
  const main = h("main", { class: "content", id: "contenido", tabindex: "-1" });

  const nav = h("nav", { class: "sidebar", id: "menu", "aria-label": "Menú principal" },
    sections.map((section) => h("div", { class: "nav-section" },
      h("p", { class: "nav-section-title", id: `nav-${section.id}` }, section.label),
      h("ul", { "aria-labelledby": `nav-${section.id}` }, section.items.map((item) => h("li", {},
        h("a", {
          href: companyHref(company.companyId, item.path),
          class: item.path === currentPath ? "active" : undefined,
          "aria-current": item.path === currentPath ? "page" : undefined,
          on: { click: () => document.body.classList.remove("menu-open") },
        }, item.label)))))));

  const menuButton = h("button", {
    type: "button",
    class: "menu-toggle",
    "aria-controls": "menu",
    "aria-expanded": "false",
    "aria-label": "Abrir menú",
    on: {
      click: (event) => {
        const openNow = document.body.classList.toggle("menu-open");
        event.currentTarget.setAttribute("aria-expanded", String(openNow));
      },
    },
  }, "☰");

  const selector = company
    ? createCompanySelector({
        companies: session.companies,
        activeId: company.companyId,
        onSelect: (next) => switchCompany(next, currentPath),
      })
    : null;

  const header = h("header", { class: "topbar" },
    h("a", { class: "skip-link", href: "#contenido", on: { click: (event) => { event.preventDefault(); main.focus(); } } }, "Ir al contenido"),
    company ? menuButton : null,
    h("div", { class: "brand" }, h("span", { class: "brand-mark", "aria-hidden": "true" }, "AY"), "AYSunat"),
    selector,
    h("div", { class: "user-area" },
      h("span", { class: "user-name", title: session.user.email }, session.user.fullName ?? session.user.email),
      h("button", { type: "button", class: "btn ghost", on: { click: logout } }, "Cerrar sesión")));

  const layout = h("div", { class: company ? "layout" : "layout no-sidebar" }, company ? nav : null, main);
  root.replaceChildren(header, layout);
  return main;
}

async function switchCompany(next, currentPath) {
  if (!confirmLeave()) return;
  // Roles y permisos se vuelven a leer: pudieron cambiar desde el inicio de sesión.
  try {
    const fresh = await loadSession();
    if (!fresh) return;
    session = fresh;
    next = session.companies.find((company) => company.companyId === next.companyId) ?? next;
  } catch {
    // sin red: se usa la información ya cargada; la API valida igual cada permiso
  }
  storeActiveCompany(localStorage, session.user.id, next.companyId);
  const keep = findNavItem(currentPath);
  const path = keep && canAccess(keep.item, next.permissions) ? currentPath : firstAllowedPath(next.permissions);
  notice = { kind: "info", text: `Ahora trabajas en ${next.legalName}.` };
  go(companyHref(next.companyId, path ?? ""));
}

async function logout() {
  if (!confirmLeave()) return;
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    // la sesión local se cierra igual
  }
  setToken(null);
  session = null;
  go(LOGIN_HREF, { replace: true });
}

function noticeBanner() {
  if (!notice) return null;
  const banner = h("div", { class: `notice ${notice.kind}`, role: notice.kind === "error" ? "alert" : "status" }, notice.text);
  notice = null;
  return banner;
}

// ---------- Pantallas ----------

function renderNoCompanies() {
  setTitle("Sin empresas");
  const main = renderShell(null, "");
  main.append(
    noticeBanner() ?? "",
    h("section", { class: "card empty-state" },
      h("h1", {}, "Aún no tienes empresas"),
      h("p", {}, "Tu usuario no pertenece a ninguna empresa. Pide al titular que te agregue como miembro, o registra una empresa nueva."),
      h("p", {}, h("a", { class: "btn primary", href: NEW_COMPANY_HREF }, "Registrar empresa"))));
}

function pageHeader(section, item, company) {
  return h("div", { class: "page-header" },
    h("p", { class: "breadcrumb" }, section.label),
    h("h1", {}, item.label),
    h("p", { class: "muted" }, item.summary, " ", h("span", { class: "nowrap" }, `· ${company.legalName}`)));
}

function renderPlaceholder(main, item) {
  main.append(h("section", { class: "card" },
    h("h2", {}, "En construcción"),
    h("p", {}, "La API ya cubre esta función. La pantalla se construirá en las próximas etapas e incluirá:"),
    h("ul", { class: "checklist" }, item.planned.map((line) => h("li", {}, line)))));
}

function renderForbidden(main, item, company) {
  main.append(h("section", { class: "card warning", role: "alert" },
    h("h2", {}, "Sin permiso para esta pantalla"),
    h("p", {}, `Tu rol en ${company.legalName} es ${company.roleLabel}, que no permite abrir «${item.label}».`),
    h("p", {}, h("a", { href: companyHref(company.companyId, firstAllowedPath(company.permissions) ?? "") }, "Volver al inicio"))));
}

async function renderHome(main, company, token) {
  const body = h("div", { class: "home-grid" }, h("section", { class: "card", "aria-busy": "true" }, h("p", { class: "muted" }, "Cargando datos de la empresa…")));
  main.append(body);
  let detail;
  try {
    detail = await api(`/api/companies/${encodeURIComponent(company.companyId)}`);
  } catch (error) {
    if (token !== renderToken) return;
    body.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (token !== renderToken) return;

  const row = (label, value) => [h("dt", {}, label), h("dd", {}, value ?? "—")];
  const status = (ok, yes, no) => h("span", { class: ok ? "pill ok" : "pill pending" }, ok ? yes : no);
  const address = [detail.addressLine, detail.district, detail.province, detail.department].filter(Boolean).join(", ");

  const shortcuts = visibleNavigation(company.permissions)
    .flatMap((section) => section.items)
    .filter((item) => item.path !== "inicio")
    .slice(0, 6);

  body.replaceChildren(...[
    h("section", { class: "card" },
      h("h2", {}, "Empresa activa"),
      h("dl", { class: "facts" },
        row("Razón social", detail.legalName),
        row("Nombre comercial", detail.tradeName),
        row("RUC", detail.ruc),
        row("Régimen", REGIMES[detail.taxRegime] ?? detail.taxRegime),
        row("Domicilio fiscal", address),
        row("Establecimiento", detail.establishmentCode ?? "0000"),
        row("Tu rol", company.roleLabel))),
    h("section", { class: "card" },
      h("h2", {}, "Preparación para emitir"),
      h("ul", { class: "status-list" },
        h("li", {}, "Certificado digital ", status(detail.hasCertificate, "Configurado", "Pendiente")),
        h("li", {}, "Clave SOL secundaria ", status(detail.hasSolCredentials, "Configurada", "Pendiente")),
        h("li", {}, "Condición ", status(detail.isActive !== false, "Activa", "Inactiva"), " ", status(detail.isHabido !== false, "Habido", "No habido")))),
    shortcuts.length
      ? h("section", { class: "card" },
          h("h2", {}, "Accesos rápidos"),
          h("ul", { class: "shortcut-list" }, shortcuts.map((item) => h("li", {},
            h("a", { href: companyHref(company.companyId, item.path) }, h("strong", {}, item.label), h("span", {}, item.summary))))))
      : null,
  ].filter(Boolean));
}

async function renderCompanySettings(main, company, token) {
  const canEdit = company.permissions.includes("company:update");
  const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando datos de la empresa…")));
  main.append(holder);
  let detail;
  try {
    detail = await api(`/api/companies/${encodeURIComponent(company.companyId)}`);
  } catch (error) {
    if (token !== renderToken) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (token !== renderToken) return;

  const { form } = createCompanyForm({
    mode: "update",
    company: detail,
    canEdit,
    onDirtyChange: setUnsaved,
    onSubmit: async (patch) => {
      await api(`/api/companies/${encodeURIComponent(company.companyId)}`, { method: "PATCH", body: patch });
      unsavedChanges = false;
      // La razón social aparece en el selector: se vuelve a leer la sesión.
      try {
        session = (await loadSession()) ?? session;
      } catch {
        // si falla, el selector se actualiza en el próximo inicio de sesión
      }
      notice = { kind: "info", text: "Datos de la empresa guardados." };
      render();
    },
  });

  holder.removeAttribute("aria-busy");
  holder.className = "settings-page";
  holder.replaceChildren(...[
    canEdit
      ? null
      : h("div", { class: "notice info", role: "status" }, `Tu rol (${company.roleLabel}) puede ver estos datos. Solo el titular o un administrador pueden cambiarlos.`),
    form,
    h("section", { class: "card" },
      h("h2", {}, "Logo y datos para PDF y ticket"),
      h("p", { class: "muted" }, "El logo, los colores, el teléfono, el correo, la web y las cuentas bancarias de la representación impresa están en Impresión."),
      h("p", {},
        h("a", { href: companyHref(company.companyId, "configuracion/impresion") }, "Ir a Impresión"),
        " · ",
        h("a", { href: NEW_COMPANY_HREF }, "Registrar otra empresa"))),
  ].filter(Boolean));
}

function renderNewCompany() {
  setTitle("Registrar empresa");
  const active = resolveActiveCompany(session.companies, null, readStoredCompany(localStorage, session.user.id));
  const main = renderShell(active ?? null, "");
  const back = () => go(active ? companyHref(active.companyId, "configuracion/empresa") : COMPANIES_HREF);
  const { form } = createCompanyForm({
    mode: "create",
    canEdit: true,
    onDirtyChange: setUnsaved,
    onCancel: () => { if (confirmLeave()) back(); },
    onSubmit: async (body) => {
      const created = await api("/api/companies", { method: "POST", body });
      unsavedChanges = false;
      session = (await loadSession()) ?? session;
      storeActiveCompany(localStorage, session.user.id, created.id);
      notice = { kind: "info", text: `Registraste «${created.legalName}» y eres su titular. Sigue con las series y el certificado digital.` };
      go(companyHref(created.id, "configuracion/empresa"));
    },
  });
  main.append(
    h("div", { class: "page-header" },
      h("p", { class: "breadcrumb" }, "Configuración"),
      h("h1", {}, "Registrar empresa"),
      h("p", { class: "muted" }, "Quedarás como titular. Usa los datos de la Ficha RUC.")),
    form);
}

// ---------- Ciclo de renderizado ----------

async function render() {
  const token = ++renderToken;
  unsavedChanges = false;
  currentHash = location.hash;
  const route = parseHash(location.hash);

  if (!session && getToken()) {
    try {
      session = await loadSession();
    } catch (error) {
      if (token !== renderToken) return;
      root.replaceChildren(h("main", { class: "login-page" }, h("section", { class: "login-card", role: "alert" },
        h("h1", {}, "No se pudo cargar AYSunat"), h("p", {}, error.message),
        h("button", { type: "button", class: "btn primary", on: { click: () => render() } }, "Reintentar"))));
      return;
    }
    if (token !== renderToken) return;
  }

  if (!session) {
    if (route.name !== "login") history.replaceState(null, "", LOGIN_HREF);
    renderLogin(notice?.text);
    notice = null;
    return;
  }

  if (route.name === "new-company") return renderNewCompany();

  if (route.name !== "company") {
    const active = resolveActiveCompany(session.companies, null, readStoredCompany(localStorage, session.user.id));
    if (!active) return renderNoCompanies();
    return go(companyHref(active.companyId, firstAllowedPath(active.permissions) ?? ""), { replace: true });
  }

  const company = session.companies.find((candidate) => candidate.companyId === route.companyId);
  if (!company) {
    const fallback = resolveActiveCompany(session.companies, null, readStoredCompany(localStorage, session.user.id));
    if (!fallback) return renderNoCompanies();
    notice = { kind: "error", text: "La empresa del enlace no existe o no tienes acceso. Te llevamos a tu empresa activa." };
    return go(companyHref(fallback.companyId, firstAllowedPath(fallback.permissions) ?? ""), { replace: true });
  }
  storeActiveCompany(localStorage, session.user.id, company.companyId);

  if (!route.path) {
    return go(companyHref(company.companyId, firstAllowedPath(company.permissions) ?? "inicio"), { replace: true });
  }

  const found = findNavItem(route.path);
  const main = renderShell(company, found?.item.path ?? route.path);
  const banner = noticeBanner();
  if (banner) main.append(banner);

  if (!found) {
    setTitle("Pantalla no encontrada");
    main.append(h("section", { class: "card warning", role: "alert" },
      h("h1", {}, "Pantalla no encontrada"),
      h("p", {}, h("a", { href: companyHref(company.companyId, firstAllowedPath(company.permissions) ?? "") }, "Volver al inicio"))));
    return;
  }

  setTitle(found.item.label);
  main.append(pageHeader(found.section, found.item, company));
  if (!canAccess(found.item, company.permissions)) return renderForbidden(main, found.item, company);
  if (found.item.id === "inicio") return renderHome(main, company, token);
  if (found.item.id === "empresa") return renderCompanySettings(main, company, token);
  if (found.item.id === "impresion") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando datos de impresión…")));
    main.append(holder);
    return renderPrintingSettings(holder, {
      companyId: company.companyId,
      canEdit: company.permissions.includes("company:update"),
      roleLabel: company.roleLabel,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "comprobantes") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, found.rest ? "Cargando el comprobante…" : "Cargando comprobantes…")));
    main.append(holder);
    return renderDocuments(holder, {
      company,
      rest: found.rest,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "registro-compras") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando compras…")));
    main.append(holder);
    return renderPurchases(holder, {
      company,
      rest: found.rest,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "sire") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando la revisión del archivo SIRE…")));
    main.append(holder);
    return renderSire(holder, { company, rest: found.rest, isCurrent: () => token === renderToken });
  }
  if (found.item.id === "libros") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando los libros contables…")));
    main.append(holder);
    return renderAccountingBooks(holder, {
      company,
      rest: found.rest,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "cierre-anual") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando el cierre anual…")));
    main.append(holder);
    return renderAnnualClose(holder, {
      company,
      rest: found.rest,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "cierre-mensual") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando el cierre mensual…")));
    main.append(holder);
    return renderMonthlyClose(holder, {
      company,
      rest: found.rest,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "envios") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando la cola de envío…")));
    main.append(holder);
    return renderSunatQueue(holder, { company, isCurrent: () => token === renderToken });
  }
  if (found.item.id === "resumenes") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando resúmenes diarios…")));
    main.append(holder);
    return renderDailySummaries(holder, { company, rest: found.rest, isCurrent: () => token === renderToken });
  }
  if (found.item.id === "emitir") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando series y opciones de emisión…")));
    main.append(holder);
    return renderEmission(holder, {
      company,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "series") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando series…")));
    main.append(holder);
    return renderSeriesSettings(holder, {
      companyId: company.companyId,
      canCreate: company.permissions.includes("series:create"),
      roleLabel: company.roleLabel,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "credenciales") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando certificado y usuario SOL…")));
    main.append(holder);
    return renderCredentialsSettings(holder, {
      company,
      canManage: company.permissions.includes("credentials:manage"),
      canReadMembers: company.permissions.includes("members:read"),
      currentUserId: session.user.id,
      roleLabel: company.roleLabel,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
    });
  }
  if (found.item.id === "usuarios") {
    const holder = h("div", { "aria-busy": "true" }, h("section", { class: "card" }, h("p", { class: "muted" }, "Cargando usuarios…")));
    main.append(holder);
    return renderMembersSettings(holder, {
      company,
      canManage: company.permissions.includes("members:manage"),
      currentUserId: session.user.id,
      onDirtyChange: setUnsaved,
      isCurrent: () => token === renderToken,
      // Cambió el propio rol o la persona salió de la empresa: se vuelven a leer sus permisos.
      onSessionChange: async (text, { left = false } = {}) => {
        setUnsaved(false);
        session = (await loadSession()) ?? session;
        notice = { kind: "info", text };
        if (left) return go(COMPANIES_HREF, { replace: true });
        const updated = session.companies.find((candidate) => candidate.companyId === company.companyId);
        if (updated && !updated.permissions.includes("members:read")) {
          return go(companyHref(updated.companyId, firstAllowedPath(updated.permissions) ?? "inicio"), { replace: true });
        }
        render();
      },
    });
  }
  renderPlaceholder(main, found.item);
}

window.addEventListener("hashchange", () => {
  if (location.hash !== currentHash && !confirmLeave()) {
    history.replaceState(null, "", currentHash);
    return;
  }
  document.body.classList.remove("menu-open");
  render();
});
window.addEventListener("beforeunload", (event) => {
  if (!unsavedChanges) return;
  event.preventDefault();
  event.returnValue = "";
});
window.addEventListener("aysunat:session-expired", () => {
  session = null;
  notice = { kind: "error", text: "Tu sesión venció. Vuelve a iniciar sesión." };
  history.replaceState(null, "", LOGIN_HREF);
  render();
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("menu-open")) document.body.classList.remove("menu-open");
});

render();
