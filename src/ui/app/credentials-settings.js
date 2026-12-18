import { api } from "./api.js";
import { h } from "./dom.js";
import {
  CERTIFICATE_STATUS, describeEvent, displayName, expiryText, formatDate, formatDateTime, formatFingerprint, LABELS,
  MAX_CERT_PASSWORD, MAX_SOL_PASSWORD, normalizeSolUser, readiness, solUserNotes, toBase64, validateCertificateForm, validateSolForm,
} from "./credentials-form.js";

/**
 * Configuración › Certificado y Clave SOL.
 * - Todos los roles con credentials:read ven el estado (sin secretos) y el historial.
 * - Titular y administrador (credentials:manage) suben o reemplazan el certificado y el usuario SOL, o los quitan.
 * - Las contraseñas solo viven en los campos del formulario: se envían una vez y se borran, nunca se guardan en el navegador.
 *
 * @param {{ company: { companyId: string, ruc: string }, canManage: boolean, canReadMembers: boolean, currentUserId: string,
 *   roleLabel: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export async function renderCredentialsSettings(holder, { company, canManage, canReadMembers, currentUserId, roleLabel, onDirtyChange, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}/credentials`;
  let status;
  let events;
  const names = new Map();
  try {
    [status, events] = await Promise.all([api(base), api(`${base}/events?limit=20`).then((r) => r.data)]);
    if (canReadMembers) {
      try {
        const members = (await api(`/api/companies/${encodeURIComponent(company.companyId)}/members`)).data;
        for (const member of members) names.set(member.userId, member.fullName || member.email);
      } catch {
        // sin nombres: el historial muestra solo fecha y acción
      }
    }
  } catch (error) {
    if (!isCurrent()) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (!isCurrent()) return;

  const who = (userId) => (!userId ? "Sistema" : userId === currentUserId ? "Tú" : names.get(userId) ?? "Otro usuario");
  const notice = h("div", { class: "notice info", role: "status", tabindex: "-1", hidden: true });
  const readinessHolder = h("div");
  const certHolder = h("div");
  const solHolder = h("div");
  const historyHolder = h("div");
  const canWrite = canManage && status.encryptionConfigured;
  const dirtyParts = { cert: false, sol: false };
  let dirty = false;
  const markDirty = (part, value) => {
    dirtyParts[part] = value;
    const next = dirtyParts.cert || dirtyParts.sol;
    if (next !== dirty) {
      dirty = next;
      onDirtyChange(dirty);
    }
  };

  function showNotice(text, warnings = []) {
    notice.replaceChildren(h("span", {}, text), ...(warnings.length ? [h("ul", {}, warnings.map((w) => h("li", {}, w)))] : []));
    notice.className = warnings.length ? "notice warn" : "notice info";
    notice.hidden = false;
    notice.focus();
  }

  async function reload() {
    try {
      [status, events] = await Promise.all([api(base), api(`${base}/events?limit=20`).then((r) => r.data)]);
    } catch {
      // se mantiene lo último leído
    }
    if (!isCurrent()) return;
    drawAll();
  }

  // ---------- Resumen ----------
  function drawReadiness() {
    const missing = readiness(status);
    let node;
    if (missing.length) node = h("div", { class: "notice warn" }, `Para enviar comprobantes a SUNAT falta ${missing.join(" y ")}.`);
    else if (!status.certificate.rucMatches) node = h("div", { class: "notice warn" }, `Hay certificado y usuario SOL, pero el certificado no está a nombre del RUC ${company.ruc}. Revísalo antes de emitir.`);
    else node = h("div", { class: "notice ok" }, "Certificado y usuario SOL listos para firmar y enviar a SUNAT.");
    readinessHolder.replaceChildren(node);
  }

  // ---------- Certificado ----------
  function certificateDetails(info) {
    const tone = CERTIFICATE_STATUS[info.status] ?? CERTIFICATE_STATUS.VALID;
    return h("dl", { class: "detail-list" },
      h("div", {}, h("dt", {}, "Estado"), h("dd", {}, h("span", { class: `pill ${tone.tone}` }, tone.label), " ", expiryText(info))),
      h("div", {}, h("dt", {}, "Titular"), h("dd", {}, displayName(info.subject),
        info.rucMatches
          ? h("span", { class: "pill ok spaced" }, `RUC ${company.ruc} coincide`)
          : h("span", { class: "pill pending spaced" }, `No figura el RUC ${company.ruc}`))),
      h("div", {}, h("dt", {}, "Emitido por"), h("dd", {}, displayName(info.issuer))),
      h("div", {}, h("dt", {}, "Vigencia"), h("dd", {}, `Del ${formatDate(info.validFrom)} al ${formatDate(info.validTo)}`)),
      h("div", {}, h("dt", {}, "N.º de serie"), h("dd", { class: "mono break" }, info.serialNumber)),
      h("div", {}, h("dt", {}, "Huella SHA-256"), h("dd", { class: "mono break small" }, formatFingerprint(info.fingerprintSha256))),
      h("div", {}, h("dt", {}, "Guardado"), h("dd", {}, `${formatDateTime(info.updatedAt)} · ${who(info.updatedBy)}`)));
  }

  function drawCertificate() {
    const info = status.certificate;
    const children = [
      h("h2", { id: "cred-cert-titulo" }, "Certificado digital"),
      h("p", { class: "muted" }, "Con este certificado AYSunat firma cada factura, boleta y nota de crédito. Debe ser un archivo .pfx o .p12 con clave RSA, emitido a nombre de la empresa."),
    ];
    if (info) {
      if (!info.rucMatches) children.push(h("p", { class: "field-note warn" }, `El RUC ${company.ruc} no aparece en el titular. Si es el certificado de otra empresa, SUNAT rechazará los comprobantes.`));
      if (info.status === "EXPIRED") children.push(h("p", { class: "field-note error" }, "El certificado venció: AYSunat no puede firmar comprobantes hasta que subas uno vigente."));
      children.push(certificateDetails(info));
    } else {
      children.push(h("p", { class: "empty-state" }, "Esta empresa aún no tiene certificado guardado."));
    }
    if (canWrite) children.push(certificateForm(Boolean(info)));
    certHolder.replaceChildren(h("section", { class: "card", "aria-labelledby": "cred-cert-titulo" }, children));
  }

  function certificateForm(replacing) {
    const errorNodes = {};
    const errorNode = (name) => (errorNodes[name] = h("p", { class: "field-error", id: `cred-${name}-error`, hidden: true }));
    const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
    const fileInput = h("input", { type: "file", id: "cred-file", accept: ".pfx,.p12,application/x-pkcs12", "aria-describedby": "cred-file-ayuda cred-file-error" });
    const password = h("input", { type: "password", id: "cred-password", maxlength: MAX_CERT_PASSWORD, autocomplete: "new-password", spellcheck: "false", "aria-describedby": "cred-password-ayuda cred-password-error" });
    const controls = { file: fileInput, password };
    const submit = h("button", { type: "submit", class: "btn primary" }, replacing ? "Reemplazar certificado" : "Guardar certificado");

    const show = (errors) => {
      for (const [name, node] of Object.entries(errorNodes)) {
        node.textContent = errors[name] ?? "";
        node.hidden = !errors[name];
        controls[name].setAttribute("aria-invalid", errors[name] ? "true" : "false");
      }
    };
    const fail = (message) => {
      summary.replaceChildren(h("strong", {}, message));
      summary.hidden = false;
      summary.focus();
    };
    const update = () => markDirty("cert", Boolean(fileInput.files?.length) || password.value !== "");

    async function onSubmit(event) {
      event.preventDefault();
      summary.hidden = true;
      const file = fileInput.files?.[0] ?? null;
      const errors = validateCertificateForm({ file, password: password.value });
      show(errors);
      if (Object.keys(errors).length) return fail("Revisa el certificado:");
      if (replacing && !window.confirm("¿Reemplazar el certificado actual? Los próximos comprobantes se firmarán con el nuevo.")) return;
      submit.disabled = true;
      submit.textContent = "Comprobando…";
      try {
        const body = { pfxBase64: toBase64(await file.arrayBuffer()), password: password.value };
        const result = await api(`${base}/certificate`, { method: "PUT", body });
        password.value = "";
        fileInput.value = "";
        markDirty("cert", false);
        if (!isCurrent()) return;
        status = { ...status, certificate: result.certificate };
        await reload();
        showNotice(`Certificado guardado. ${expiryText(result.certificate)}.`, result.warnings ?? []);
      } catch (failure) {
        if (!isCurrent()) return;
        password.value = "";
        update();
        fail(failure.message);
        password.focus();
      } finally {
        submit.disabled = false;
        submit.textContent = replacing ? "Reemplazar certificado" : "Guardar certificado";
      }
    }

    const remove = replacing
      ? h("button", { type: "button", class: "btn ghost danger", on: { click: () => removeCredential("certificate") } }, "Quitar certificado")
      : null;

    return h("form", { class: "subform", novalidate: true, "aria-label": replacing ? "Reemplazar certificado" : "Subir certificado", on: { submit: onSubmit, input: update, change: update } },
      h("h3", {}, replacing ? "Reemplazar certificado" : "Subir certificado"),
      summary,
      h("div", { class: "field-grid" },
        h("div", { class: "field" }, h("label", { for: "cred-file" }, LABELS.file), fileInput,
          h("p", { class: "field-help", id: "cred-file-ayuda" }, "Archivo .pfx o .p12, de hasta 64 KB."), errorNode("file")),
        h("div", { class: "field" }, h("label", { for: "cred-password" }, LABELS.password), password,
          h("p", { class: "field-help", id: "cred-password-ayuda" }, "La que te dio tu proveedor. Se usa una sola vez para abrir el archivo y no se muestra después."), errorNode("password"))),
      h("div", { class: "form-actions inline" }, submit, remove));
  }

  // ---------- Usuario SOL ----------
  function drawSol() {
    const info = status.sol;
    const children = [
      h("h2", { id: "cred-sol-titulo" }, "Usuario secundario SOL"),
      h("p", { class: "muted" }, "AYSunat lo usa para enviar comprobantes, resúmenes y bajas a SUNAT y consultar sus respuestas. Usa un usuario secundario creado en SUNAT Operaciones en Línea con el perfil de emisión electrónica, no tu Clave SOL principal."),
    ];
    if (info) {
      children.push(h("dl", { class: "detail-list" },
        h("div", {}, h("dt", {}, "Usuario"), h("dd", { class: "mono" }, info.solUserHint)),
        h("div", {}, h("dt", {}, "Se envía a SUNAT como"), h("dd", { class: "mono" }, info.sunatUsernameHint)),
        h("div", {}, h("dt", {}, "Clave SOL"), h("dd", {}, "Guardada y cifrada. No se puede ver; si cambió, vuelve a escribirla.")),
        h("div", {}, h("dt", {}, "Guardado"), h("dd", {}, `${formatDateTime(info.updatedAt)} · ${who(info.updatedBy)}`))));
    } else {
      children.push(h("p", { class: "empty-state" }, "Esta empresa aún no tiene usuario SOL guardado."));
    }
    if (canWrite) children.push(solForm(Boolean(info)));
    solHolder.replaceChildren(h("section", { class: "card", "aria-labelledby": "cred-sol-titulo" }, children));
  }

  function solForm(replacing) {
    const errorNodes = {};
    const errorNode = (name) => (errorNodes[name] = h("p", { class: "field-error", id: `cred-${name}-error`, hidden: true }));
    const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
    const user = h("input", { id: "cred-solUser", maxlength: 41, autocomplete: "off", spellcheck: "false", class: "mono upper", "aria-describedby": "cred-solUser-ayuda cred-solUser-error" });
    const password = h("input", { type: "password", id: "cred-solPassword", maxlength: MAX_SOL_PASSWORD, autocomplete: "new-password", spellcheck: "false", "aria-describedby": "cred-solPassword-error" });
    const notes = h("div", { role: "status" });
    const controls = { solUser: user, solPassword: password };
    const label = replacing ? "Actualizar usuario SOL" : "Guardar usuario SOL";
    const submit = h("button", { type: "submit", class: "btn primary" }, label);

    const show = (errors) => {
      for (const [name, node] of Object.entries(errorNodes)) {
        node.textContent = errors[name] ?? "";
        node.hidden = !errors[name];
        controls[name].setAttribute("aria-invalid", errors[name] ? "true" : "false");
      }
    };
    const fail = (message) => {
      summary.replaceChildren(h("strong", {}, message));
      summary.hidden = false;
      summary.focus();
    };
    const update = () => {
      notes.replaceChildren(...solUserNotes(user.value, company.ruc).map((text) => h("p", { class: "field-note info" }, text)));
      markDirty("sol", user.value.trim() !== "" || password.value !== "");
    };
    user.addEventListener("input", () => {
      const { selectionStart, selectionEnd } = user;
      user.value = user.value.toUpperCase();
      user.setSelectionRange(selectionStart, selectionEnd);
    });

    async function onSubmit(event) {
      event.preventDefault();
      summary.hidden = true;
      const values = { solUser: user.value, solPassword: password.value };
      const errors = validateSolForm(values, company.ruc);
      show(errors);
      if (Object.keys(errors).length) return fail("Revisa el usuario SOL:");
      submit.disabled = true;
      submit.textContent = "Guardando…";
      try {
        const result = await api(`${base}/sol`, { method: "PUT", body: { solUser: normalizeSolUser(values.solUser, company.ruc), solPassword: values.solPassword } });
        user.value = "";
        password.value = "";
        markDirty("sol", false);
        if (!isCurrent()) return;
        await reload();
        showNotice(`Usuario SOL ${result.sol.solUserHint} guardado. AYSunat lo usará en el próximo envío a SUNAT.`, result.warnings ?? []);
      } catch (failure) {
        if (!isCurrent()) return;
        password.value = "";
        update();
        fail(failure.message);
      } finally {
        submit.disabled = false;
        submit.textContent = label;
      }
    }

    const remove = replacing
      ? h("button", { type: "button", class: "btn ghost danger", on: { click: () => removeCredential("sol") } }, "Quitar usuario SOL")
      : null;

    return h("form", { class: "subform", novalidate: true, "aria-label": label, on: { submit: onSubmit, input: update } },
      h("h3", {}, replacing ? "Cambiar usuario o Clave SOL" : "Registrar usuario SOL"),
      summary,
      h("div", { class: "field-grid" },
        h("div", { class: "field" }, h("label", { for: "cred-solUser" }, LABELS.solUser), user,
          h("p", { class: "field-help", id: "cred-solUser-ayuda" }, `Solo el usuario, sin el RUC. Por ejemplo, si en SUNAT entras como ${company.ruc} + FACTURA1, escribe FACTURA1.`), errorNode("solUser")),
        h("div", { class: "field" }, h("label", { for: "cred-solPassword" }, LABELS.solPassword), password, errorNode("solPassword"))),
      notes,
      h("div", { class: "form-actions inline" }, submit, remove));
  }

  async function removeCredential(kind) {
    const question = kind === "certificate"
      ? "¿Quitar el certificado? AYSunat no podrá firmar comprobantes de esta empresa hasta que subas otro."
      : "¿Quitar el usuario SOL? AYSunat no podrá enviar comprobantes a SUNAT hasta que registres otro.";
    if (!window.confirm(question)) return;
    try {
      await api(`${base}/${kind}`, { method: "DELETE" });
      markDirty(kind === "certificate" ? "cert" : "sol", false);
      if (!isCurrent()) return;
      await reload();
      showNotice(kind === "certificate" ? "Certificado quitado." : "Usuario SOL quitado.");
    } catch (failure) {
      if (!isCurrent()) return;
      notice.replaceChildren(failure.message);
      notice.className = "notice error";
      notice.hidden = false;
      notice.focus();
    }
  }

  // ---------- Historial ----------
  function drawHistory() {
    const body = events.length === 0
      ? h("p", { class: "muted" }, "Sin cambios registrados.")
      : h("div", { class: "table-scroll", role: "region", "aria-labelledby": "cred-historial", tabindex: "0" },
        h("table", { class: "data-table" },
          h("caption", { class: "visually-hidden" }, "Últimos cambios del certificado y del usuario SOL"),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Cambio"), h("th", { scope: "col" }, "Detalle"), h("th", { scope: "col" }, "Por"))),
          h("tbody", {}, events.map((event) => {
            const text = describeEvent(event);
            return h("tr", {},
              h("td", { class: "nowrap" }, formatDateTime(event.createdAt)),
              h("td", {}, text.label),
              h("td", { class: "small" }, text.detail || h("span", { class: "muted" }, "—")),
              h("td", {}, who(event.actorUserId)));
          }))));
    historyHolder.replaceChildren(h("section", { class: "card" },
      h("h2", { id: "cred-historial" }, "Historial de cambios"),
      h("p", { class: "muted" }, "Los últimos 20 cambios. Nunca se registran contraseñas ni claves."),
      body));
  }

  function drawAll() {
    drawReadiness();
    drawCertificate();
    drawSol();
    drawHistory();
  }

  const intro = [];
  if (!status.encryptionConfigured) {
    intro.push(h("section", { class: "card warning", role: "alert" },
      h("h2", {}, "Falta la clave de cifrado del servidor"),
      h("p", {}, "AYSunat cifra el certificado y la Clave SOL antes de guardarlos, y este servidor no tiene CREDENTIALS_MASTER_KEY. Puedes ver el estado, pero no guardar nada."),
      h("p", {}, "Para activarla: en la carpeta del proyecto ejecuta ", h("code", {}, "npm run credentials:keygen"),
        ", copia la línea que imprime a tu archivo .env, guárdala también en tu gestor de contraseñas y reinicia ", h("code", {}, "npm run api:dev"), ".")));
  } else if (!canManage) {
    intro.push(h("div", { class: "notice info", role: "status" }, `Tu rol (${roleLabel}) puede ver el estado. Solo el titular o un administrador pueden subir el certificado o el usuario SOL.`));
  }

  holder.removeAttribute("aria-busy");
  holder.className = "settings-page";
  drawAll();
  holder.replaceChildren(notice, ...intro, readinessHolder, certHolder, solHolder, historyHolder);
}
