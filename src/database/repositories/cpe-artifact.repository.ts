/**
 * Archivos de cada comprobante emitido: el XML firmado (para reenviarlo a SUNAT
 * sin volver a firmarlo) y la CDR que SUNAT devuelva.
 */
export interface CpeArtifactEntity {
  cpeId: string;
  companyId: string;
  zipFileName: string;
  xmlSigned: string;
  cdrXml?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SaveCpeArtifactDto {
  cpeId: string;
  companyId: string;
  zipFileName: string;
  xmlSigned: string;
}

export interface ICpeArtifactRepository {
  save(dto: SaveCpeArtifactDto): Promise<void>;
  attachCdr(cpeId: string, cdrXml: string): Promise<void>;
  find(cpeId: string): Promise<CpeArtifactEntity | null>;
}

export class MemoryCpeArtifactRepository implements ICpeArtifactRepository {
  private items = new Map<string, CpeArtifactEntity>();

  async save(dto: SaveCpeArtifactDto): Promise<void> {
    const now = new Date().toISOString();
    const previous = this.items.get(dto.cpeId);
    this.items.set(dto.cpeId, { ...previous, ...dto, createdAt: previous?.createdAt ?? now, updatedAt: now });
  }

  async attachCdr(cpeId: string, cdrXml: string): Promise<void> {
    const item = this.items.get(cpeId);
    if (item) Object.assign(item, { cdrXml, updatedAt: new Date().toISOString() });
  }

  async find(cpeId: string): Promise<CpeArtifactEntity | null> {
    const item = this.items.get(cpeId);
    return item ? { ...item } : null;
  }
}
