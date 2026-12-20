import { api, ApiClientError } from "./api.js";
import { h } from "./dom.js";
import {
  assignableRoles, describeMembershipEvent, displayMember, formatDate, formatDateTime, LABELS, memberActions, normalizeEmail,
  recentEvents, ROLE_DESCRIPTIONS, ROLE_LABELS, ROLES, roleChangeWarning, sortMembers, validateMemberForm,
} from "./members-form.js";

/**
 * Configuración › Usuarios: miembros de la empresa con su rol, alta de personas que ya tienen cuenta,
 * cambio de rol, retiro, salida voluntaria e historial. Quien solo tiene members:read ve la lista.
 *
 * @param {{ company: any, canManage: boolean, currentUserId: string, onDirtyChange: (dirty: boolean) => void,
 *   onSessionChange: (message: string, options?: { left?: boolean }) => Promise<void>, isCurrent: () => boolean }} options
 */
export async function renderMembersSettings(holder, { company, canManage, currentUserId, onDirtyChange, onSessionChange, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}/members`;
  let members, events;
  async function load() {
    const [list, history] = await Promise.all([api(base), api(`${base}/events`)]);
    members = sortMembers(list.data);
    events = history.data;
    for (const [userId, person] of Object.entries(history.people ?? {})) knownNames.set(userId, displayMember(person));
    for (const member of members) knownNames.set(member.userId, displayMember(member));
  }
  const knownNames = new Map();
  try {
    await load();
  } catch (error) {
    if (!isCurrent()) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (!isCurrent()) return;

  const actor = { actorRole: company.role, actorId: currentUserId, canManage };
  const notice = h("div", { class: "notice info", role: "status", tabindex: "-1", hidden: true });
  const listHolder = h("div");
  const historyHolder = h("div");
  const pendingRows = new Set();
  let formDirty = false;

  function syncDirty() {
    onDirtyChange(formDirty || pendingRows.size > 0);
  }

  function say(text, tone = "info") {
    notice.className = `notice ${tone}`;
    notice.textContent = text;
    notice.hidden = false;
    notice.focus();
  }

  const name = (userId) => (userId === currentUserId ? "Tú" : knownNames.get(userId) ?? "Usuario retirado");

  // ---------- Lista ----------
  function drawList() {
    pendingRows.clear();
    syncDirty();
    listHolder.replaceChildren(h("ul", { class: "member-list", "aria-label": "Miembros de la empresa" }, members.map(drawMember)));
  }

  function drawMember(member) {
    const actions = memberActions(actor, member, members);
    const rowId = `miembro-${member.userId}`;
    const editable = actions.roles.length > 1;
    // Con selector de rol el rol ya se ve en el selector; sin él, se muestra como etiqueta.
    const pills = editable ? [] : [h("span", { class: member.role === "OWNER" ? "pill ok" : "pill neutral" }, ROLE_LABELS[member.role] ?? member.roleLabel)];
    if (actions.self) pills.push(h("span", { class: "pill neutral spaced" }, "Tú"));
    if (!member.isActive) pills.push(h("span", { class: "pill error spaced" }, "Cuenta desactivada"));

    const error = h("p", { class: "field-error", role: "alert", hidden: true });
    const controls = [];

    if (editable) {
      const select = h("select", { id: `${rowId}-rol`, "aria-label": `Rol de ${displayMember(member)}` },
        actions.roles.map((role) => h("option", { value: role, selected: role === member.role }, ROLE_LABELS[role])));
      const apply = h("button", { type: "button", class: "btn primary small-btn", hidden: true }, "Guardar rol");
      const cancel = h("button", { type: "button", class: "btn ghost small-btn", hidden: true }, "Cancelar");
      const toggle = () => {
        const changed = select.value !== member.role;
        apply.hidden = cancel.hidden = !changed;
        changed ? pendingRows.add(member.userId) : pendingRows.delete(member.userId);
        syncDirty();
      };
      select.addEventListener("change", toggle);
      cancel.addEventListener("click", () => { select.value = member.role; error.hidden = true; toggle(); });
      apply.addEventListener("click", async () => {
        const to = select.value;
        const warning = roleChangeWarning({ self: actions.self, from: member.role, to });
        const question = `¿Cambiar el rol de ${actions.self ? "tu cuenta" : displayMember(member)} de ${ROLE_LABELS[member.role]} a ${ROLE_LABELS[to]}?${warning ? `\n\n${warning}` : ""}`;
        if (!window.confirm(question)) return;
        error.hidden = true;
        apply.disabled = select.disabled = true;
        apply.textContent = "Guardando…";
        try {
          await api(`${base}/${encodeURIComponent(member.userId)}`, { method: "PATCH", body: { role: to } });
          if (!isCurrent()) return;
          pendingRows.delete(member.userId);
          syncDirty();
          const text = actions.self ? `Tu rol ahora es ${ROLE_LABELS[to]}.` : `${displayMember(member)} ahora es ${ROLE_LABELS[to]}.`;
          if (actions.self) return onSessionChange(text);
          await reload(text);
        } catch (failure) {
          if (!isCurrent()) return;
          await failed(failure, error);
          apply.disabled = select.disabled = false;
          apply.textContent = "Guardar rol";
        }
      });
      controls.push(h("label", { class: "visually-hidden", for: `${rowId}-rol` }, `Rol de ${displayMember(member)}`), select, apply, cancel);
    }

    if (actions.canRemove) {
      controls.push(h("button", {
        type: "button", class: "btn ghost danger small-btn",
        on: { click: async (event) => {
          const button = event.currentTarget;
          if (!window.confirm(`¿Quitar a ${displayMember(member)} de ${company.legalName}?\n\nDejará de ver esta empresa al instante. Su cuenta y sus otras empresas no cambian.`)) return;
          button.disabled = true;
          try {
            await api(`${base}/${encodeURIComponent(member.userId)}`, { method: "DELETE" });
            if (!isCurrent()) return;
            await reload(`${displayMember(member)} ya no tiene acceso a esta empresa.`);
          } catch (failure) {
            if (!isCurrent()) return;
            button.disabled = false;
            await failed(failure, error);
          }
        } },
      }, "Quitar"));
    }

    if (actions.self && actions.canLeave) {
      controls.push(h("button", {
        type: "button", class: "btn ghost danger small-btn",
        on: { click: async (event) => {
          const button = event.currentTarget;
          if (!window.confirm(`¿Salir de ${company.legalName}?\n\nDejarás de verla al instante. Para volver, un titular o administrador tendrá que agregarte otra vez.`)) return;
          button.disabled = true;
          try {
            await api(`${base}/${encodeURIComponent(member.userId)}`, { method: "DELETE" });
            if (!isCurrent()) return;
            pendingRows.clear();
            formDirty = false;
            syncDirty();
            await onSessionChange(`Saliste de ${company.legalName}.`, { left: true });
          } catch (failure) {
            if (!isCurrent()) return;
            button.disabled = false;
            await failed(failure, error);
          }
        } },
      }, "Salir de la empresa"));
    }

    const identity = h("div", { class: "member-id" },
      h("strong", {}, member.fullName || member.email),
      ...(member.fullName ? [h("span", { class: "muted small break" }, member.email)] : []),
      h("span", { class: "muted small" }, `Desde el ${formatDate(member.createdAt)}`));

    return h("li", { class: "member-row", id: rowId },
      identity,
      h("div", { class: "member-role" }, ...pills),
      h("div", { class: "member-actions" }, ...controls),
      ...(actions.note ? [h("p", { class: "muted small member-note" }, actions.note)] : []),
      error);
  }

  async function failed(failure, errorNode) {
    errorNode.textContent = failure.message;
    errorNode.hidden = false;
    // Otro titular o administrador pudo cambiar la lista mientras tanto.
    if (failure instanceof ApiClientError && [404, 409, 403].includes(failure.status)) {
      try {
        await load();
        if (!isCurrent()) return;
        drawList();
        drawHistory();
        say(`${failure.message} Actualizamos la lista con los datos actuales.`, "warn");
      } catch { /* se muestra el error en la fila */ }
    }
  }

  async function reload(message) {
    try {
      await load();
    } catch {
      // La acción ya se aplicó; la lista se actualiza al volver a abrir la pantalla.
    }
    if (!isCurrent()) return;
    drawList();
    drawHistory();
    say(message);
  }

  // ---------- Historial ----------
  function drawHistory() {
    const rows = recentEvents(events);
    historyHolder.replaceChildren(rows.length === 0
      ? h("p", { class: "empty-state" }, "Aún no hay cambios registrados.")
      : h("div", { class: "table-scroll", role: "region", "aria-labelledby": "usuarios-historial", tabindex: "0" },
        h("table", { class: "data-table" },
          h("caption", { class: "visually-hidden" }, "Altas, cambios de rol y retiros de la empresa"),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Cambio"), h("th", { scope: "col" }, "Detalle"), h("th", { scope: "col" }, "Por"))),
          h("tbody", {}, rows.map((event) => {
            const text = describeMembershipEvent(event, name);
            return h("tr", {},
              h("td", {}, formatDateTime(event.createdAt)),
              h("td", {}, text.action),
              h("td", {}, text.detail),
              h("td", {}, event.actorUserId ? name(event.actorUserId) : "Sistema"));
          })))));
  }

  // ---------- Alta ----------
  function addForm() {
    const roles = assignableRoles(company.role);
    const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
    const emailError = h("p", { class: "field-error", id: "miembro-email-error", hidden: true });
    const roleError = h("p", { class: "field-error", id: "miembro-role-error", hidden: true });
    const email = h("input", { id: "miembro-email", type: "email", name: "email", maxlength: 254, autocomplete: "off", spellcheck: "false", "aria-describedby": "miembro-email-ayuda miembro-email-error", required: true });
    const role = h("select", { id: "miembro-role", name: "role", "aria-describedby": "miembro-role-ayuda miembro-role-error" },
      roles.map((code) => h("option", { value: code, selected: code === "BILLING" }, ROLE_LABELS[code])));
    const roleHelp = h("p", { class: "field-help", id: "miembro-role-ayuda" });
    const submit = h("button", { type: "submit", class: "btn primary" }, "Agregar a la empresa");

    const refresh = () => {
      roleHelp.textContent = ROLE_DESCRIPTIONS[role.value] ?? "";
      const dirty = normalizeEmail(email.value) !== "";
      if (dirty !== formDirty) { formDirty = dirty; syncDirty(); }
    };
    const showErrors = (errors) => {
      for (const [node, control, key] of [[emailError, email, "email"], [roleError, role, "role"]]) {
        node.textContent = errors[key] ?? "";
        node.hidden = !errors[key];
        control.setAttribute("aria-invalid", errors[key] ? "true" : "false");
      }
    };
    const showSummary = (message, errors = {}) => {
      const items = Object.entries(errors).map(([key, text]) => h("li", {}, h("a", { href: `#miembro-${key}`, on: { click: (event) => { event.preventDefault(); (key === "email" ? email : role).focus(); } } }, `${LABELS[key]}: ${text}`)));
      summary.replaceChildren(h("strong", {}, message), ...(items.length ? [h("ul", {}, items)] : []));
      summary.hidden = false;
      summary.focus();
    };

    async function onSubmit(event) {
      event.preventDefault();
      notice.hidden = true;
      summary.hidden = true;
      const values = { email: email.value, role: role.value };
      const errors = validateMemberForm(values, members);
      showErrors(errors);
      if (Object.keys(errors).length) return showSummary("Revisa estos campos:", errors);
      submit.disabled = true;
      submit.textContent = "Agregando…";
      try {
        const added = await api(base, { method: "POST", body: { email: normalizeEmail(values.email), role: values.role } });
        if (!isCurrent()) return;
        email.value = "";
        role.value = roles.includes("BILLING") ? "BILLING" : roles[0];
        showErrors({});
        refresh();
        await reload(`${added.email} ya es ${added.roleLabel} de ${company.legalName}. Verá la empresa la próxima vez que entre o recargue AYSunat.`);
      } catch (failure) {
        if (!isCurrent()) return;
        if (failure instanceof ApiClientError && failure.code === "USER_NOT_FOUND") {
          const fieldErrors = { email: "No hay una cuenta de AYSunat con ese correo. Primero hay que crearla (ver abajo) y luego agregarla aquí." };
          showErrors(fieldErrors);
          showSummary("No se agregó:", fieldErrors);
        } else if (failure instanceof ApiClientError && failure.code === "ALREADY_MEMBER") {
          const fieldErrors = { email: "Esa persona ya pertenece a la empresa; cambia su rol en la lista." };
          showErrors(fieldErrors);
          showSummary("No se agregó:", fieldErrors);
          await reload("La lista se actualizó.");
        } else {
          showSummary(failure.message);
        }
      } finally {
        submit.disabled = false;
        submit.textContent = "Agregar a la empresa";
      }
    }

    refresh();
    return h("form", { class: "card", novalidate: true, "aria-labelledby": "miembro-titulo", on: { submit: onSubmit, input: refresh, change: refresh } },
      h("h2", { id: "miembro-titulo" }, "Agregar a una persona"),
      h("p", { class: "muted" }, "La persona debe tener ya una cuenta en AYSunat. Escribe el correo con el que entra y elige qué podrá hacer en esta empresa."),
      summary,
      h("div", { class: "field-grid" },
        h("div", { class: "field" }, h("label", { for: "miembro-email" }, LABELS.email), email,
          h("p", { class: "field-help", id: "miembro-email-ayuda" }, "Por ejemplo: caja1@miempresa.pe"), emailError),
        h("div", { class: "field" }, h("label", { for: "miembro-role" }, LABELS.role), role, roleHelp, roleError)),
      h("details", { class: "help-details" },
        h("summary", {}, "¿Y si la persona aún no tiene cuenta?"),
        h("p", { class: "small" }, "Por ahora las cuentas se crean en la computadora donde corre AYSunat, desde la carpeta del proyecto:"),
        h("pre", { class: "mono small" }, 'npm run user:create -- --email caja1@miempresa.pe --name "Nombre Apellido"'),
        h("p", { class: "small" }, "El comando pide la contraseña sin mostrarla. Después, agrega aquí a la persona con su correo.")),
      h("div", { class: "form-actions inline" }, submit));
  }

  function rolesCard() {
    return h("details", { class: "card help-details" },
      h("summary", {}, h("strong", {}, "Qué puede hacer cada rol")),
      h("dl", { class: "detail-list" }, ROLES.map((code) => h("div", {}, h("dt", {}, ROLE_LABELS[code]), h("dd", {}, ROLE_DESCRIPTIONS[code])))));
  }

  drawList();
  drawHistory();
  holder.removeAttribute("aria-busy");
  holder.className = "settings-page";

  const listCard = h("section", { class: "card", "aria-labelledby": "usuarios-lista" },
    h("h2", { id: "usuarios-lista" }, `Personas con acceso (${members.length})`),
    h("p", { class: "muted" }, "Cada persona tiene un rol por empresa: puede ser titular en una y facturador en otra."),
    listHolder);
  const historyCard = h("section", { class: "card", "aria-labelledby": "usuarios-historial" },
    h("h2", { id: "usuarios-historial" }, "Historial de accesos"),
    h("p", { class: "muted" }, "Los últimos 30 cambios: quién agregó, cambió de rol o quitó a cada persona."),
    historyHolder);

  holder.replaceChildren(
    notice,
    ...(canManage ? [] : [h("div", { class: "notice info", role: "status" }, `Tu rol (${company.roleLabel}) puede ver quién tiene acceso. Solo el titular o un administrador pueden agregar, cambiar o quitar personas.`)]),
    listCard,
    ...(canManage ? [addForm()] : []),
    rolesCard(),
    historyCard);
}
