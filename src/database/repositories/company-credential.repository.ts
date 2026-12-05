/**
 * Credenciales cifradas por empresa. El repositorio solo ve texto cifrado y metadatos
 * no sensibles; el cifrado y descifrado ocurren en CompanyCredentialsService.
 */
export const CREDENTIAL_KINDS = ["CERTIFICATE", "SOL"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export type CredentialEventAction =
  | "CERTIFICATE_SET"
  | "CERTIFICATE_DELETED"
  | "SOL_SET"
  | "SOL_DELETED"
  | "KEY_ROTATED";

/** Metadatos visibles (nunca contienen la clave privada, contraseñas ni la Clave SOL). */
export type CredentialMetadata = Record<string, string | number | boolean | null>;

export interface StoredCredential {
  companyId: string;
  kind: CredentialKind;
  keyId: string;
  ciphertext: string;
  metadata: CredentialMetadata;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface SaveCredentialInput {
  companyId: string;
  kind: CredentialKind;
  keyId: string;
  ciphertext: string;
  metadata: CredentialMetadata;
  actorUserId: string | null;
  action: CredentialEventAction;
  /** Detalle no sensible del evento (huella del certificado, vencimiento...). */
  eventDetail?: CredentialMetadata;
}

export interface CredentialEvent {
  id: string;
  companyId: string;
  kind: CredentialKind;
  action: CredentialEventAction;
  actorUserId?: string;
  detail: CredentialMetadata;
  createdAt: string;
}

export interface ICompanyCredentialRepository {
  /** Crea o reemplaza la credencial y registra el evento en la misma operación. */
  save(input: SaveCredentialInput): Promise<StoredCredential>;
  find(companyId: string, kind: CredentialKind): Promise<StoredCredential | null>;
  listByCompany(companyId: string): Promise<StoredCredential[]>;
  /** Borra la credencial y registra el evento. Devuelve false si no existía. */
  delete(companyId: string, kind: CredentialKind, actorUserId: string | null): Promise<boolean>;
  listEvents(companyId: string, limit: number): Promise<CredentialEvent[]>;
  /** Credenciales cifradas con una clave distinta de `activeKeyId` (para rotar). */
  listNotUsingKey(activeKeyId: string, limit: number): Promise<StoredCredential[]>;
  /**
   * Reemplaza el texto cifrado solo si sigue siendo `expectedCiphertext`
   * (otro proceso pudo actualizarla mientras tanto). Devuelve si se aplicó.
   */
  replaceCiphertext(
    companyId: string,
    kind: CredentialKind,
    expectedCiphertext: string,
    keyId: string,
    ciphertext: string,
  ): Promise<boolean>;
}

const DELETE_ACTION: Record<CredentialKind, CredentialEventAction> = {
  CERTIFICATE: "CERTIFICATE_DELETED",
  SOL: "SOL_DELETED",
};

export function deleteActionFor(kind: CredentialKind): CredentialEventAction {
  return DELETE_ACTION[kind];
}

const clone = (credential: StoredCredential): StoredCredential => ({ ...credential, metadata: { ...credential.metadata } });

export class MemoryCompanyCredentialRepository implements ICompanyCredentialRepository {
  private readonly credentials = new Map<string, StoredCredential>();
  private readonly events: CredentialEvent[] = [];
  private nextEventId = 1;

  constructor(private readonly companyExists: (companyId: string) => Promise<boolean> = async () => true) {}

  private key(companyId: string, kind: CredentialKind): string {
    return `${companyId}|${kind}`;
  }

  private log(companyId: string, kind: CredentialKind, action: CredentialEventAction, actorUserId: string | null, detail: CredentialMetadata = {}): void {
    this.events.push({
      id: String(this.nextEventId++),
      companyId,
      kind,
      action,
      actorUserId: actorUserId ?? undefined,
      detail: { ...detail },
      createdAt: new Date().toISOString(),
    });
  }

  async save(input: SaveCredentialInput): Promise<StoredCredential> {
    if (!(await this.companyExists(input.companyId))) throw new Error(`Empresa con ID ${input.companyId} no encontrada.`);
    const now = new Date().toISOString();
    const previous = this.credentials.get(this.key(input.companyId, input.kind));
    const stored: StoredCredential = {
      companyId: input.companyId,
      kind: input.kind,
      keyId: input.keyId,
      ciphertext: input.ciphertext,
      metadata: { ...input.metadata },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      updatedBy: input.actorUserId ?? undefined,
    };
    this.credentials.set(this.key(input.companyId, input.kind), stored);
    this.log(input.companyId, input.kind, input.action, input.actorUserId, input.eventDetail);
    return clone(stored);
  }

  async find(companyId: string, kind: CredentialKind): Promise<StoredCredential | null> {
    const stored = this.credentials.get(this.key(companyId, kind));
    return stored ? clone(stored) : null;
  }

  async listByCompany(companyId: string): Promise<StoredCredential[]> {
    return [...this.credentials.values()].filter((c) => c.companyId === companyId).map(clone);
  }

  async delete(companyId: string, kind: CredentialKind, actorUserId: string | null): Promise<boolean> {
    const deleted = this.credentials.delete(this.key(companyId, kind));
    if (deleted) this.log(companyId, kind, deleteActionFor(kind), actorUserId);
    return deleted;
  }

  async listEvents(companyId: string, limit: number): Promise<CredentialEvent[]> {
    return this.events
      .filter((event) => event.companyId === companyId)
      .slice()
      .reverse()
      .slice(0, limit)
      .map((event) => ({ ...event, detail: { ...event.detail } }));
  }

  async listNotUsingKey(activeKeyId: string, limit: number): Promise<StoredCredential[]> {
    return [...this.credentials.values()].filter((c) => c.keyId !== activeKeyId).slice(0, limit).map(clone);
  }

  async replaceCiphertext(companyId: string, kind: CredentialKind, expectedCiphertext: string, keyId: string, ciphertext: string): Promise<boolean> {
    const stored = this.credentials.get(this.key(companyId, kind));
    if (!stored || stored.ciphertext !== expectedCiphertext) return false;
    stored.keyId = keyId;
    stored.ciphertext = ciphertext;
    this.log(companyId, kind, "KEY_ROTATED", null, { keyId });
    return true;
  }
}
