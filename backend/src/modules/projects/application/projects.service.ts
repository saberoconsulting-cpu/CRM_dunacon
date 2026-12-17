import { inspectPdfContractTemplate } from '../../../shared/application/pdf-contract-template';
import { inspectContractTemplate, downloadContractTemplate } from '../../../shared/application/contract-template';
import { randomUUID } from 'crypto';
// modules/projects/application/projects.service.ts
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DeepPartial, IsNull, Not, In } from 'typeorm';
import { ProjectEntity } from '../../../shared/infrastructure/entities/project.entity';
import { BlockEntity } from '../../../shared/infrastructure/entities/block.entity';
import { LotEntity } from '../../../shared/infrastructure/entities/lot.entity';
import { PlanEntity } from '../../../shared/infrastructure/entities/plan.entity';
import { AuditLogEntity } from '../../../shared/infrastructure/entities/audit-log.entity';
import { ProjectDocumentEntity } from '../../../shared/infrastructure/entities/project-document.entity';
import { UserProjectEntity } from '../../../shared/infrastructure/entities/user-project.entity';
import { uploadProjectPhoto, deleteProjectPhoto, deleteCloudinaryAssetUrl, uploadToCloudinary } from '../../../shared/infrastructure/upload/cloudinary.util';
import { CreateProjectDto } from './dto/create-project.dto';
import { initializeProjectCashflows } from './cashflow-template';
import { assertProjectAccess } from '../../../shared/application/project-access';

@Injectable()
export class ProjectsService {
  constructor(
    @InjectRepository(ProjectEntity)
    private readonly projectRepo: Repository<ProjectEntity>,
    @InjectRepository(LotEntity)
    private readonly lotRepo: Repository<LotEntity>,
    @InjectRepository(BlockEntity)
    private readonly blockRepo: Repository<BlockEntity>,
    @InjectRepository(PlanEntity)
    private readonly planRepo: Repository<PlanEntity>,
    @InjectRepository(AuditLogEntity)
    private readonly auditRepo: Repository<AuditLogEntity>,
    @InjectRepository(ProjectDocumentEntity)
    private readonly projectDocumentRepo: Repository<ProjectDocumentEntity>,
    @InjectRepository(UserProjectEntity)
    private readonly userProjectRepo: Repository<UserProjectEntity>,
  ) {}

  async audit(userId: number, action: string, entity?: string, entityId?: number) {
    await this.auditRepo.save({ userId, action, entity, entityId });
  }

  private async geocode(location?: string): Promise<{ latitude?: number; longitude?: number }> {
    if (!location || !location.trim()) return {};
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=pe&q=${encodeURIComponent(location)}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'CRM-Inmobiliario/1.0 (dev)' },
      });
      if (!res.ok) return {};
      const list = await res.json();
      const hit = Array.isArray(list) && list[0];
      if (hit && hit.lat != null && hit.lon != null) {
        return { latitude: Number(hit.lat), longitude: Number(hit.lon) };
      }
      return {};
    } catch {
      return {};
    }
  }

  async create(dto: CreateProjectDto, actorId: number) {
    let lat = dto.latitude;
    let lng = dto.longitude;
    const shouldGeocode = (lat == null || lng == null);
    if (shouldGeocode) {
      const g = await this.geocode(dto.location);
      if (g.latitude != null && g.longitude != null) { lat = g.latitude; lng = g.longitude; }
    }
    const project = this.projectRepo.create({
      name: dto.name,
      description: dto.description,
      location: dto.location,
      lotDeliveryDate: dto.lotDeliveryDate ?? null,
      condominiumDeliveryDate: dto.condominiumDeliveryDate ?? null,
      status: dto.status || 'active',
      latitude: lat != null ? String(lat) : null,
      longitude: lng != null ? String(lng) : null,
      referencePrice: dto.referencePrice != null ? String(dto.referencePrice) : null,
    } as DeepPartial<ProjectEntity>);
    return this.projectRepo.manager.transaction(async manager => {
      const saved = await manager.getRepository(ProjectEntity).save(project);
      await initializeProjectCashflows(manager, saved.id, actorId);
      await manager.getRepository(AuditLogEntity).save({
        userId: actorId, action: 'CREAR_PROYECTO', entity: 'projects', entityId: saved.id,
      });
      return saved;
    });
  }

  async list(user?: { id: number; role: string }) {
    const where: any = { deletedAt: IsNull() };
    if (user && user.role === 'agent') {
      const rows = await this.userProjectRepo.find({ where: { userId: user.id } });
      const allowed = rows.map((row) => Number(row.projectId)).filter(Boolean);
      if (!allowed.length) return [];
      where.id = In(allowed);
    }
    const projects = await this.projectRepo.find({ where, order: { sortOrder: 'ASC', createdAt: 'DESC', id: 'DESC' } });
    const withStats = await Promise.all(
      projects.map(async (p) => {
        const [total, disponibles, reservados, adelantos, primeras, vendidos] =
          await Promise.all([
            this.lotRepo.count({ where: { projectId: p.id } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'disponible' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'reservado' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'adelanto' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'primera_cuota' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'vendido' } }),
          ]);
        return { ...p, stats: { total, disponibles, reservados, adelantos, primeras, vendidos } };
      }),
    );
    return withStats;
  }

  async reorder(projectIds: number[], actorId: number) {
    await this.projectRepo.manager.transaction(async manager => {
      const repo = manager.getRepository(ProjectEntity);
      const projects = await repo.createQueryBuilder('p').where('p.deletedAt IS NULL')
        .orderBy('p.id', 'ASC').setLock('pessimistic_write').getMany();
      const ids = new Set(projectIds);
      if (ids.size !== projectIds.length || projects.length !== projectIds.length || projects.some(p => !ids.has(p.id))) {
        throw new BadRequestException('La lista de proyectos ha cambiado. Recarga la pagina e intenta de nuevo.');
      }
      for (const [sortOrder, id] of projectIds.entries()) await repo.update(id, { sortOrder });
      await manager.getRepository(AuditLogEntity).save({ userId: actorId, action: 'ORDENAR_PROYECTOS', entity: 'projects' });
    });
    return { ok: true };
  }

  async getOne(id: number, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, id, user);
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    return project;
  }

  async update(id: number, dto: CreateProjectDto, actorId: number) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    let lat = dto.latitude ?? Number(project.latitude);
    let lng = dto.longitude ?? Number(project.longitude);
    const wantsGeo = (lat == null || isNaN(lat) || lng == null || isNaN(lng));
    if (wantsGeo && !dto.latitude && !dto.longitude) {
      const g = await this.geocode(dto.location || project.location || '');
      if (g.latitude != null && g.longitude != null) { lat = g.latitude; lng = g.longitude; }
    }

    Object.assign(project, { ...dto, latitude: undefined, longitude: undefined });
    project.name = dto.name ?? project.name;
    if (dto.description !== undefined) project.description = dto.description;
    if (dto.location !== undefined) project.location = dto.location;
    if (dto.status !== undefined) project.status = dto.status;
    if (dto.referencePrice != null) project.referencePrice = String(dto.referencePrice);
    if (lat != null && !isNaN(lat)) project.latitude = String(lat);
    if (lng != null && !isNaN(lng)) project.longitude = String(lng);
    const saved = await this.projectRepo.save(project);
    await this.audit(actorId, 'EDITAR_PROYECTO', 'projects', id);
    return saved;
  }

  async setStatus(id: number, status: 'active' | 'inactive', actorId: number) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.status = status;
    await this.projectRepo.save(project);
    await this.audit(actorId, 'ESTADO_PROYECTO', 'projects', id);
    return { ok: true };
  }

  async updateCover(id: number, coverImageUrl: string, actorId: number) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.coverImageUrl = coverImageUrl;
    await this.projectRepo.save(project);
    await this.audit(actorId, 'SUBIR_PORTADA', 'projects', id);
    return project;
  }

  async updateLogo(id: number, logoImageUrl: string, actorId: number) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.logoImageUrl = logoImageUrl;
    await this.projectRepo.save(project);
    await this.audit(actorId, 'SUBIR_LOGO_PROYECTO', 'projects', id);
    return project;
  }

  async deleteProject(id: number, actorId: number) {
    return this.purge(id, actorId);
  }

  async history() {
    const projects = await this.projectRepo.find({
      where: { deletedAt: Not(IsNull()) },
      order: { deletedAt: 'DESC' },
    });
    const withStats = await Promise.all(
      projects.map(async (p) => {
        const [total, disponibles, reservados, adelantos, primeras, vendidos] =
          await Promise.all([
            this.lotRepo.count({ where: { projectId: p.id } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'disponible' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'reservado' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'adelanto' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'primera_cuota' } }),
            this.lotRepo.count({ where: { projectId: p.id, status: 'vendido' } }),
          ]);
        return { ...p, stats: { total, disponibles, reservados, adelantos, primeras, vendidos } };
      }),
    );
    return withStats;
  }

  async restore(id: number, actorId: number) {
    const project = await this.projectRepo.findOne({ where: { id } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    project.deletedAt = null;
    await this.projectRepo.save(project);
    await this.audit(actorId, 'RESTAURAR_PROYECTO', 'projects', id).catch(() => {});
    return project;
  }

  async purge(id: number, _actorId: number) {
    const cleanupKey = `project_asset_cleanup_${id}`;
    let assetUrls: string[] = [];
    await this.projectRepo.manager.transaction(async (manager) => {
      const [project] = await manager.query('SELECT id, cover_image_url, logo_image_url, photos FROM projects WHERE id = $1 FOR UPDATE', [id]);
      if (!project) {
        const [pending] = await manager.query('SELECT value FROM app_settings WHERE key = $1', [cleanupKey]);
        if (!pending) throw new NotFoundException('Proyecto no encontrado');
        assetUrls = JSON.parse(pending.value || '[]');
        return;
      }

      const urls = new Set<string>();
      const add = (value: unknown) => { if (typeof value === 'string' && value) urls.add(value); };
      add(project.cover_image_url); add(project.logo_image_url);
      for (const photo of project.photos || []) add(photo.url);
      for (const row of await manager.query('SELECT image_url FROM plan WHERE project_id = $1', [id])) add(row.image_url);
      for (const row of await manager.query('SELECT plan_voucher_url FROM lots WHERE project_id = $1', [id])) add(row.plan_voucher_url);
      for (const row of await manager.query('SELECT url FROM project_documents WHERE project_id = $1', [id])) add(row.url);
      for (const row of await manager.query(`SELECT voucher_url, voucher_urls, approval_document_url, receipt_document_url
        FROM payments WHERE project_id = $1`, [id])) {
        add(row.voucher_url); add(row.approval_document_url); add(row.receipt_document_url);
        for (const url of row.voucher_urls || []) add(url);
      }
      for (const table of ['accounting_invoices', 'accounting_cash']) {
        for (const row of await manager.query(`SELECT data FROM ${table} WHERE project_id = $1`, [id])) {
          for (const attachment of row.data?.attachments || []) add(attachment.url);
        }
      }
      assetUrls = [...urls];
      if (assetUrls.length) await manager.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [cleanupKey, JSON.stringify(assetUrls)]);

      await manager.query(`DELETE FROM audit_log WHERE entity = 'financial_transactions'
        AND entity_id IN (SELECT id FROM financial_transactions WHERE project_id = $1)`, [id]);
      await manager.query(`DELETE FROM audit_log WHERE entity = 'expenses'
        AND entity_id IN (SELECT id FROM expenses WHERE project_id = $1)`, [id]);

      // Las relaciones ON DELETE SET NULL dejarían movimientos y gastos sin
      // proyecto, contaminando los reportes generales.
      await manager.query(`DELETE FROM financial_transactions WHERE project_id = $1
        OR lot_id IN (SELECT id FROM lots WHERE project_id = $1)
        OR payment_id IN (SELECT id FROM payments WHERE project_id = $1)
        OR campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1)`, [id]);
      await manager.query(`DELETE FROM expenses WHERE project_id = $1
        OR campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1)`, [id]);

      // Un cliente puede tener operaciones en otros proyectos. Solo se borra
      // cuando todas sus referencias comerciales pertenecen a este proyecto.
      await manager.query(`DELETE FROM clients c
        WHERE (c.project_interest_id = $1
          OR c.campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1)
          OR EXISTS (SELECT 1 FROM sales s WHERE s.client_id = c.id AND s.project_id = $1)
          OR EXISTS (SELECT 1 FROM lots l WHERE l.client_id = c.id AND l.project_id = $1)
          OR EXISTS (SELECT 1 FROM payments p WHERE p.client_id = c.id AND p.project_id = $1)
          OR EXISTS (SELECT 1 FROM quotes q WHERE q.client_id = c.id AND q.project_id = $1))
          AND (c.project_interest_id IS NULL OR c.project_interest_id = $1)
          AND (c.campaign_id IS NULL OR c.campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1))
          AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.client_id = c.id AND s.project_id <> $1)
          AND NOT EXISTS (SELECT 1 FROM lots l WHERE l.client_id = c.id AND l.project_id <> $1)
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.client_id = c.id AND p.project_id <> $1)
          AND NOT EXISTS (SELECT 1 FROM quotes q WHERE q.client_id = c.id AND q.project_id <> $1)`, [id]);
      await manager.query(`UPDATE clients SET
        project_interest_id = CASE WHEN project_interest_id = $1 THEN NULL ELSE project_interest_id END,
        campaign_id = CASE WHEN campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1) THEN NULL ELSE campaign_id END
        WHERE project_interest_id = $1 OR campaign_id IN (SELECT id FROM campaigns WHERE project_id = $1)`, [id]);
      await manager.query('DELETE FROM campaigns WHERE project_id = $1', [id]);

      // Estas tablas no tienen clave foránea hacia projects.
      await manager.query('DELETE FROM cashflow_models WHERE project_id = $1', [id]);
      await manager.query('DELETE FROM sale_project_counters WHERE project_id = $1', [id]);
      await manager.query('DELETE FROM payment_project_counters WHERE project_id = $1', [id]);
      await manager.query(`DELETE FROM app_settings WHERE key = ANY($1::text[])`, [[
        `finance_dashboard_${id}`, `finance_financial_data_${id}`,
        `finance_classification_${id}`, `accounting_parameters_${id}`,
      ]]);
      await manager.query("DELETE FROM audit_log WHERE entity = 'projects' AND entity_id = $1", [id]);
      for (const [entity, table] of [
        ['plan', 'plan'], ['streets', 'streets'], ['lots', 'lots'],
        ['sales', 'sales'], ['quotes', 'quotes'], ['payments', 'payments'],
        ['project_documents', 'project_documents'],
        ['project_lot_catalog', 'project_lot_catalog'],
        ['project_lot_data', 'project_lot_data'],
      ]) {
        await manager.query(`DELETE FROM audit_log WHERE entity = $2 AND entity_id IN
          (SELECT id FROM "${table}" WHERE project_id = $1)`, [id, entity]);
      }

      // El resto de tablas propias (lotes, ventas, pagos, facturas, bancos,
      // documentos, presupuestos) usan ON DELETE CASCADE.
      await manager.query('DELETE FROM projects WHERE id = $1', [id]);
    });
    const pendingAssets: string[] = [];
    for (let offset = 0; offset < assetUrls.length; offset += 10) {
      const batch = assetUrls.slice(offset, offset + 10);
      const results = await Promise.allSettled(batch.map((url) => deleteCloudinaryAssetUrl(url)));
      results.forEach((result, index) => { if (result.status === 'rejected') pendingAssets.push(batch[index]); });
    }
    if (pendingAssets.length) {
      await this.projectRepo.manager.query('UPDATE app_settings SET value = $2 WHERE key = $1', [cleanupKey, JSON.stringify(pendingAssets)]);
    } else {
      await this.projectRepo.manager.query('DELETE FROM app_settings WHERE key = $1', [cleanupKey]);
    }
    return { ok: true, pendingAssets: pendingAssets.length };
  }

  async listDocuments(projectId: number, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, projectId, user);
    const project = await this.projectRepo.findOne({ where: { id: projectId } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');

    const documents = await this.projectDocumentRepo.find({
      where: { projectId },
      order: { createdAt: 'DESC' },
    });

    return documents.map((doc) => ({
      id: doc.id,
      projectId: doc.projectId,
      kind: doc.kind,
      originalName: doc.originalName,
      fileName: doc.fileName,
      mimeType: doc.mimeType,
      size: Number(doc.size || 0),
      url: doc.url,
      publicId: doc.publicId,
      createdAt: doc.createdAt,
    }));
  }

  async contractTemplateFile(projectId: number, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, projectId, user);
    const template = await this.projectDocumentRepo.findOne({ where: { projectId, kind: 'contrato_venta' }, order: { createdAt: 'DESC', id: 'DESC' } });
    if (!template) throw new NotFoundException('Sube primero la plantilla de contrato del proyecto.');
    return { buffer: await downloadContractTemplate(template.url), fileName: template.originalName, contentType: /\.pdf$/i.test(template.originalName) ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  }

  async contractTemplate(projectId: number, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, projectId, user);
    const template = await this.projectDocumentRepo.findOne({ where: { projectId, kind: 'contrato_venta' }, order: { createdAt: 'DESC', id: 'DESC' } });
    if (!template) throw new NotFoundException('Sube primero la plantilla de contrato del proyecto.');
    const buffer = await downloadContractTemplate(template.url);
    const isPdf = /\.pdf$/i.test(template.originalName);
    const { text, fields, availableFields } = isPdf ? await inspectPdfContractTemplate(buffer) : inspectContractTemplate(buffer);
    return { originalName: template.originalName, text, fields, availableFields, format: isPdf ? 'pdf' : 'docx' };
  }

  async uploadDocument(projectId: number, kind: string, file: Express.Multer.File, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, projectId, user);
    const project = await this.projectRepo.findOne({ where: { id: projectId } });
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    if (!file) throw new NotFoundException('Archivo no recibido');

    if (kind === 'contrato_venta') {
      if (!/\.(docx|pdf)$/i.test(file.originalname)) throw new BadRequestException('Sube un contrato en PDF o Word .docx.');
      if (file.size > 10 * 1024 * 1024) throw new BadRequestException('El archivo supera el límite de 10 MB.');
      if (/\.pdf$/i.test(file.originalname)) {
        if (!file.buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new BadRequestException('El archivo no es un PDF válido.');
        await inspectPdfContractTemplate(file.buffer);
      } else {
        inspectContractTemplate(file.buffer);
      }
    }

    const uploaded = await uploadToCloudinary(file.buffer, 'documents');

    const saved = await this.projectDocumentRepo.save({
      projectId,
      kind,
      originalName: file.originalname,
      fileName: file.originalname,
      mimeType: file.mimetype,
      size: String(file.size || 0),
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
    });

    await this.audit(user.id, 'SUBIR_DOCUMENTO', 'project_documents', saved.id).catch(() => {});

    return {
      id: saved.id,
      projectId: saved.projectId,
      kind: saved.kind,
      originalName: saved.originalName,
      fileName: saved.fileName,
      mimeType: saved.mimeType,
      size: Number(saved.size || 0),
      url: saved.url,
      publicId: saved.publicId,
      createdAt: saved.createdAt,
    };
  }

  private async checkPhotoAccess(projectId: number, user: { id: number; role: string }) {
    await assertProjectAccess(this.userProjectRepo, projectId, user);
  }

  async listPhotos(projectId: number, user: { id: number; role: string }) {
    await this.checkPhotoAccess(projectId, user);
    const project = await this.projectRepo.createQueryBuilder('p').addSelect('p.photos')
      .where('p.id = :projectId AND p.deletedAt IS NULL', { projectId }).getOne();
    if (!project) throw new NotFoundException('Proyecto no encontrado');
    return project.photos || [];
  }

  async addPhoto(projectId: number, file: Express.Multer.File, user: { id: number; role: string }) {
    await this.checkPhotoAccess(projectId, user);
    if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      throw new BadRequestException('Selecciona una foto JPG, PNG o WebP');
    }
    let uploaded: { secure_url: string; public_id: string } | undefined;
    try {
      return await this.projectRepo.manager.transaction(async manager => {
        const repo = manager.getRepository(ProjectEntity);
        const project = await repo.createQueryBuilder('p').addSelect('p.photos')
          .setLock('pessimistic_write').where('p.id = :projectId AND p.deletedAt IS NULL', { projectId }).getOne();
        if (!project) throw new NotFoundException('Proyecto no encontrado');
        if ((project.photos || []).length >= 10) throw new BadRequestException('Ya tienes 10 fotos. Para reemplazar una, elimina una foto existente y sube la nueva.');
        uploaded = await uploadProjectPhoto(file.buffer);
        project.photos = [...(project.photos || []), { id: randomUUID(), url: uploaded.secure_url, publicId: uploaded.public_id, name: file.originalname }];
        await repo.update(projectId, { photos: project.photos });
        return project.photos;
      });
    } catch (error) {
      if (uploaded) await deleteProjectPhoto(uploaded.public_id).catch(() => {});
      throw error;
    }
  }

  async removePhoto(projectId: number, photoId: string, user: { id: number; role: string }) {
    await this.checkPhotoAccess(projectId, user);
    return this.projectRepo.manager.transaction(async manager => {
      const repo = manager.getRepository(ProjectEntity);
      const project = await repo.createQueryBuilder('p').addSelect('p.photos')
        .setLock('pessimistic_write').where('p.id = :projectId AND p.deletedAt IS NULL', { projectId }).getOne();
      if (!project) throw new NotFoundException('Proyecto no encontrado');
      const photo = (project.photos || []).find(p => p.id === photoId);
      if (!photo) throw new NotFoundException('Foto no encontrada');
      await deleteProjectPhoto(photo.publicId);
      project.photos = project.photos.filter(p => p.id !== photoId);
      await repo.update(projectId, { photos: project.photos });
      return project.photos;
    });
  }

  async dashboard(id: number, user: { id: number; role: string }) {
    const project = await this.getOne(id, user);
    const plan = await this.planRepo.findOne({ where: { projectId: id } });
    const streets = await this.blockRepo.find({ where: { projectId: id } });
    const lots = await this.lotRepo.find({ where: { projectId: id } });
    const lotsWithCompat = lots.map((lot) => ({ ...lot, blockId: lot.streetId }));
    return { project, plan, streets, blocks: streets, lots: lotsWithCompat };
  }
}
