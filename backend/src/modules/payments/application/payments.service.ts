import { ProjectScope, scopeProjectQuery, projectScopeSql, projectScopeParameters } from '../../../shared/application/project-scope';
import { calendarDate } from '../../../shared/domain/calendar-date';
// modules/payments/application/payments.service.ts
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { PaymentEntity } from '../../../shared/infrastructure/entities/payment.entity';
import { LotEntity } from '../../../shared/infrastructure/entities/lot.entity';
import { LotStatusHistoryEntity } from '../../../shared/infrastructure/entities/lot-status-history.entity';
import { FinancialTransactionEntity } from '../../../shared/infrastructure/entities/financial-transaction.entity';
import { ClientEntity } from '../../../shared/infrastructure/entities/client.entity';
import { UserEntity } from '../../../shared/infrastructure/entities/user.entity';
import { SaleEntity } from '../../../shared/infrastructure/entities/sale.entity';
import { SaleInstallmentEntity } from '../../../shared/infrastructure/entities/sale-installment.entity';
import { NotificationsGateway } from '../../../shared/infrastructure/websocket/notifications.gateway';
import { ApprovePaymentDto, CreatePaymentDto, EditPaymentDto } from './dto/payment.dto';
import { AuditLogEntity } from '../../../shared/infrastructure/entities/audit-log.entity';
import { extraordinaryAllocation, installmentCoverage, moneyCents, InstallmentAllocation } from '../domain/installment-allocation';
import { comparePaymentsForDisplay, paymentConcept, paymentConceptLabel, paymentConceptRank } from '../domain/payment-order';

// Estado comercial al que conduce cada tipo de pago
const TYPE_STATUS: Record<string, string> = {
  reserva: 'reservado',
  adelanto: 'reservado',
  primera_cuota: 'vendido',
};

@Injectable()
export class PaymentsService {
  constructor(
    @InjectRepository(PaymentEntity)
    private readonly paymentRepo: Repository<PaymentEntity>,
    @InjectRepository(LotEntity)
    private readonly lotRepo: Repository<LotEntity>,
    @InjectRepository(LotStatusHistoryEntity)
    private readonly historyRepo: Repository<LotStatusHistoryEntity>,
    @InjectRepository(FinancialTransactionEntity)
    private readonly txnRepo: Repository<FinancialTransactionEntity>,
    @InjectRepository(ClientEntity)
    private readonly clientRepo: Repository<ClientEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(SaleEntity)
    private readonly saleRepo: Repository<SaleEntity>,
    @InjectRepository(SaleInstallmentEntity)
    private readonly installmentRepo: Repository<SaleInstallmentEntity>,
    private readonly gateway: NotificationsGateway,
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async register(dto: CreatePaymentDto, actorId: number) {
    const lot = await this.lotRepo.findOne({ where: { id: dto.lotId } });
    if (!lot) throw new BadRequestException('Lote no encontrado');
    if (Number(lot.projectId) !== Number(dto.projectId)) throw new BadRequestException('El lote no pertenece al proyecto indicado');
    const currentSale = await this.saleRepo.findOne({ where: { lotId: lot.id }, order: { id: 'DESC' } });
    const clientRaw = currentSale?.clientId ?? lot.clientId ?? dto.clientId ?? undefined;
    const agentRaw = currentSale?.agentId ?? lot.agentId ?? dto.agentId ?? undefined;
    const clientId = typeof clientRaw === 'number' ? clientRaw : undefined;
    const agentId = typeof agentRaw === 'number' ? agentRaw : undefined;

    // El pago, el movimiento financiero, el historial y el estado del lote deben
    // quedar todos o ninguno: antes cada save() era independiente y un fallo a
    // mitad de camino (o la validación de "lote ya tiene asesor" de abajo) podía
    // dejar el pago registrado sin su movimiento contable o sin actualizar el lote.
    let lotStatusChanged = false;
    const saved = await this.dataSource.transaction(async (manager) => {
      // Serialize registration per lot so two requests cannot claim the same installment.
      await manager.getRepository(LotEntity).findOne({ where: { id: dto.lotId }, lock: { mode: 'pessimistic_write' } });
      // Preserve the conversion rate entered for this payment, falling back to
      // the sale quote for USD payments. All amounts arrive normalized to USD.
      const quoteRates = currentSale ? await manager.query(
        `SELECT q.exchange_rate AS "exchangeRate" FROM quotes q
          WHERE q.lot_id = $1 AND q.deleted_at IS NULL
            AND (($3::integer IS NOT NULL AND q.id = $3)
              OR ($3::integer IS NULL AND q.client_id = $2 AND q.status IN ('convertida','aprobada')))
          ORDER BY q.id DESC LIMIT 1`,
        [currentSale.lotId, currentSale.clientId || null, currentSale.quoteId || null],
      ) : [];
      const saleRate = Number(dto.exchangeRate ?? quoteRates[0]?.exchangeRate ?? 0);
      const concept = paymentConcept(dto.type);
      let allocations: InstallmentAllocation[] = [];
      let allocationSchedule: SaleInstallmentEntity[] = [];
      let registeredPayments: PaymentEntity[] = [];
      if (dto.isExtraordinary && (!['cuota', 'cuota_inicial'].includes(concept) || !currentSale)) {
        throw new BadRequestException('El ingreso extraordinario solo se aplica a cuotas de una venta con cronograma.');
      }
      if (concept === 'cuota' && currentSale) {
        allocationSchedule = await manager.getRepository(SaleInstallmentEntity).find({ where: { saleId: currentSale.id }, order: { installmentNo: 'ASC' } });
        registeredPayments = await manager.getRepository(PaymentEntity).find({ where: { lotId: dto.lotId } });
        const coverage = installmentCoverage(allocationSchedule, registeredPayments);
        const target = coverage.find(row => row.availableCents > 0);
        if (!target) throw new BadRequestException('Todas las cuotas ya tienen un pago registrado. Revisa el historial y los pagos pendientes de aprobacion.');
        if (dto.dueDate && String(dto.dueDate).slice(0, 10) !== String(target.installment.dueDate).slice(0, 10)) {
          throw new BadRequestException('La cuota seleccionada ya cambio o tiene un pago registrado. Selecciona nuevamente el lote para cargar la siguiente cuota.');
        }
        if (dto.isExtraordinary) {
          const dateParts = new Intl.DateTimeFormat('en', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
          const part = (type: string) => dateParts.find(value => value.type === type)?.value || '';
          const paidDate = dto.paidAt || `${part('year')}-${part('month')}-${part('day')}`;
          try { allocations = extraordinaryAllocation(allocationSchedule, registeredPayments, dto.amount, paidDate); }
          catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'No se pudo distribuir el pago.'); }
        } else {
          if (moneyCents(dto.amount) !== target.availableCents) throw new BadRequestException('El monto en US$ debe coincidir con la cuota pendiente del cronograma.');
          const inst = target.installment;
          allocations = [{ saleId: Number(inst.saleId), installmentId: Number(inst.id), installmentNo: inst.installmentNo, dueDate: String(inst.dueDate).slice(0, 10), amount: target.availableCents / 100, kind: 'installment' }];
        }
      }
      if (concept === 'reserva') {
        const existingReserva = await manager.getRepository(PaymentEntity).count({
          where: { lotId: dto.lotId, type: 'reserva' },
        });
        if (existingReserva > 0) {
          throw new BadRequestException('La reserva de este lote ya fue registrada. El siguiente pago debe ser cuota inicial o cuota, segun el cronograma.');
        }
      }
      if (concept === 'cuota_inicial') {
        const sale = await manager.getRepository(SaleEntity).findOne({ where: { lotId: dto.lotId }, order: { id: 'DESC' } });
        const cuotaInicialTotal = Math.max(0, Number((sale as any)?.cuotaInicial || 0));
        const partsMatch = String(sale?.conditions || '').match(/Pago inicial:\s*(\d+)\s*partes/i);
        const initialParts = cuotaInicialTotal > 0 ? Math.max(1, partsMatch ? Number(partsMatch[1] || 1) : 1) : 1;
        const existingInitials = await manager.getRepository(PaymentEntity).find({
          where: [
            { lotId: dto.lotId, type: 'adelanto' },
            { lotId: dto.lotId, type: 'cuota_inicial' },
          ],
        });
        const alreadyRegistered = existingInitials.reduce((sum, p) => sum + Number(p.amountUsd ?? p.amount ?? 0)
          - (p.installmentAllocations || []).reduce((total, allocation) => total + Number(allocation.amount), 0), 0);
        const pendingInitial = Math.max(0, cuotaInicialTotal - alreadyRegistered);
        if (pendingInitial <= 0 || (!dto.isExtraordinary && existingInitials.length >= initialParts)) {
          throw new BadRequestException(initialParts === 1
            ? 'La cuota inicial ya fue registrada. El siguiente pago debe ser una cuota del cronograma.'
            : `La cuota inicial ya tiene sus ${initialParts} partes registradas. El siguiente pago debe ser una cuota del cronograma.`);
        }
        if (dto.isExtraordinary) {
          if (moneyCents(dto.amount) < moneyCents(pendingInitial)) throw new BadRequestException('Primero debes cubrir la cuota inicial pendiente.');
          const surplus = (moneyCents(dto.amount) - moneyCents(pendingInitial)) / 100;
          if (surplus > 0) {
            allocationSchedule = await manager.getRepository(SaleInstallmentEntity).find({ where: { saleId: currentSale!.id }, order: { installmentNo: 'ASC' } });
            registeredPayments = await manager.getRepository(PaymentEntity).find({ where: { lotId: dto.lotId } });
            try { allocations = extraordinaryAllocation(allocationSchedule, registeredPayments, surplus, dto.paidAt || '', true); }
            catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'No se pudo amortizar el saldo.'); }
          }
        } else if (cuotaInicialTotal > 0 && alreadyRegistered + Number(dto.amount || 0) > cuotaInicialTotal + 0.01) {
          throw new BadRequestException(`Este monto supera la cuota inicial pendiente. Falta registrar como maximo US$ ${pendingInitial.toFixed(2)} de cuota inicial.`);
        }
      }

      const payment = manager.create(PaymentEntity, {
        projectId: dto.projectId,
        lotId: dto.lotId,
        clientId,
        agentId,
        type: dto.type,
        amount: String(dto.amount),
        isExtraordinary: !!dto.isExtraordinary,
        installmentAllocations: allocations,
        paymentMethod: dto.paymentMethod || 'otro',
        reference: dto.reference || undefined,
        dueDate: dto.dueDate || undefined,
        status: dto.dueDate ? 'pendiente' : 'pagado',
        paidAt: dto.paidAt ? new Date(`${dto.paidAt}T00:00:00-05:00`) : dto.dueDate ? undefined : new Date(),
        note: dto.note,
        createdBy: actorId,
        exchangeRate: Number.isFinite(saleRate) && saleRate > 0 ? String(saleRate) : null,
        amountUsd: String(dto.amount),
        bankOperationNumber: dto.bankOperationNumber || null,
        receiptNumber: dto.receiptNumber || null,
        receiptValue: dto.isExtraordinary ? String(dto.amount) : dto.receiptValue != null ? String(dto.receiptValue) : null,
      });
      // Si no hay fecha de vencimiento, se considera pago inmediato (pagado)
      if (!dto.dueDate) payment.status = 'pagado';
      const savedPayment = await manager.save(payment);
      if (!savedPayment || !savedPayment.id) {
        throw new Error('No se pudo registrar el pago');
      }

      if (allocations.length) {
        const coverage = installmentCoverage(allocationSchedule, [...registeredPayments, savedPayment]);
        for (const allocation of allocations) {
          const row = coverage.find(item => Number(item.installment.id) === allocation.installmentId)!;
          await manager.update(SaleInstallmentEntity, { id: allocation.installmentId }, {
            paymentId: savedPayment.id, status: row.reduced ? 'reducida' : row.paid ? 'pagado' : 'pendiente',
          });
        }
        if (savedPayment.status === 'pagado') await this.mergeTinyFinalBalance(manager, allocationSchedule, [...registeredPayments, savedPayment]);
      }

      // Finanzas solo debe reconocer dinero cobrado. Si el pago nace pendiente,
      // el ingreso se crea cuando se marque o apruebe como pagado.
      if (savedPayment.status === 'pagado') {
        const client = clientId ? await manager.findOne(ClientEntity, { where: { id: clientId } }) : null;
        const recordedBy = await manager.findOne(UserEntity, { where: { id: actorId } });
        await manager.save(FinancialTransactionEntity, {
          projectId: dto.projectId,
          lotId: dto.lotId,
          clientId,
          paymentId: savedPayment.id,
          createdBy: actorId,
          lotLabel: lot?.code || null,
          clientLabel: client?.fullName || null,
          paymentMethod: savedPayment.paymentMethod || null,
          paymentCategory: savedPayment.type,
          classification: 'Venta de lote',
          agentName: recordedBy?.name || null,
          type: 'ingreso',
          category: dto.type,
          concept: `Pago ${dto.type} del lote ${lot?.code ?? ''}`,
          amount: String(dto.amount),
          txnDate: savedPayment.paidAt || new Date(),
        });
      }

      // Asesor/responsable automático y bloqueo de venta "robada".
      // Reservar/adelantar = compromete el lote a su vendedor (regla de negocio).
      if (lot && TYPE_STATUS[dto.type] && lot.status !== 'vendido') {
        const claim = dto.agentId != null && !Number.isNaN(Number(dto.agentId)) ? Number(dto.agentId) : (actorId || null);
        const owning = lot.agentId == null ? null : Number(lot.agentId);
        if (owning && claim && owning !== claim) {
          const msg = 'Este lote ya tiene un asesor responsable de su venta.';
          throw new BadRequestException(msg + ' Puedes verlo, pero para gestionarlo o reasignarlo pídelo al administrador (evita registrar ventas duplicadas o ajenas).');
        }
        if (!owning && claim) {
          lot.agentId = claim; // queda el responsable de esta venta
        }

        // Actualizar estado comercial del lote según el tipo de pago
        const target = TYPE_STATUS[dto.type];
        if (lot.status !== target) {
          await manager.save(LotStatusHistoryEntity, {
            lotId: lot.id,
            fromStatus: lot.status,
            toStatus: target,
            userId: actorId,
            note: `Pago por ${dto.type}`,
          });
          lot.status = target;
          await manager.save(LotEntity, lot);
          lotStatusChanged = true;
        }
      }

      return savedPayment;
    });

    // Eventos en tiempo real, solo una vez comprometida la transacción.
    if (lotStatusChanged && lot) this.gateway.emitToAll('lot.updated', lot);
    this.gateway.emitToAll('payment.created', saved);
    return saved;
  }

  async list(filters: {
    projectScope?: ProjectScope;
    projectId?: number;
    lotId?: number;
    agentId?: number;
    status?: string;
    type?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, filters.page ?? 1);
    const limit = Math.min(200, Math.max(1, filters.limit ?? 20));

    const applyFilters = (qb: any) => {
      scopeProjectQuery(qb, 'p', filters.projectScope);
      if (filters.projectId) qb.andWhere('p.project_id = :projectId', { projectId: filters.projectId });
      if (filters.lotId) qb.andWhere('p.lot_id = :lotId', { lotId: filters.lotId });
      if (filters.agentId) qb.andWhere('p.agent_id = :agentId', { agentId: filters.agentId });
      if (filters.status) qb.andWhere('p.status = :status', { status: filters.status });
      if (filters.type) qb.andWhere('p.type = :type', { type: filters.type });
      if (filters.from) qb.andWhere("COALESCE(p.paid_at, p.due_date, p.created_at) >= :from", { from: filters.from });
      if (filters.to) qb.andWhere("COALESCE(p.paid_at, p.due_date, p.created_at) < (:to::date + INTERVAL '1 day')", { to: filters.to });
      return qb;
    };

    const qb = applyFilters(
      this.paymentRepo
        .createQueryBuilder('p')
        .leftJoinAndSelect(LotEntity, 'l', 'l.id = p.lot_id')
        .leftJoinAndSelect(ClientEntity, 'c', 'c.id = p.client_id')
        .leftJoinAndSelect(UserEntity, 'u', 'u.id = p.created_by')
        .leftJoinAndSelect(UserEntity, 'au', 'au.id = p.approved_by')
        .leftJoin(SaleEntity, 's', 's.id = (SELECT MAX(s2.id) FROM sales s2 WHERE s2.lot_id = p.lot_id)')
        .select([
          'p.id', 'p.projectNumber', 'p.projectId', 'p.lotId', 'p.clientId', 'p.agentId', 'p.type', 'p.amount',
          'p.dueDate', 'p.paymentMethod', 'p.reference', 'p.voucherUrl', 'p.voucherUrls', 'p.paidAt', 'p.status', 'p.createdAt',
          'p.note', 'p.exchangeRate', 'p.amountUsd', 'p.bankOperationNumber', 'p.receiptNumber', 'p.receiptValue',
          'p.approvalDocumentUrl', 'p.receiptDocumentUrl', 'p.approvedAt', 'p.isExtraordinary', 'p.installmentAllocations',
        ])
        // Postgres pliega a minúsculas cualquier alias sin comillas — mismo bug
        // ya corregido en lots.service.ts y sales.service.ts.
        .addSelect('l.code AS "lotCode"')
        .addSelect('l.area_m2 AS "lotAreaM2"')
        .addSelect(`COALESCE((
          SELECT q.final_price_usd
          FROM quotes q
          WHERE q.lot_id = p.lot_id
            AND q.deleted_at IS NULL
            AND q.status IN ('convertida', 'aprobada')
          ORDER BY CASE WHEN q.client_id = p.client_id THEN 0 ELSE 1 END, q.id DESC
          LIMIT 1
        ), s.sale_price, l.final_price, l.sale_price, l.price) AS "salePrice"`)
        .addSelect(`COALESCE((
          SELECT q.cuota_inicial_usd
          FROM quotes q
          WHERE q.lot_id = p.lot_id
            AND q.deleted_at IS NULL
            AND q.status IN ('convertida', 'aprobada')
          ORDER BY CASE WHEN q.client_id = p.client_id THEN 0 ELSE 1 END, q.id DESC
          LIMIT 1
        ), s.cuota_inicial) AS "saleCuotaInicial"`)
        .addSelect(`COALESCE((
          SELECT q.valor_cuota_usd
          FROM quotes q
          WHERE q.lot_id = p.lot_id
            AND q.deleted_at IS NULL
            AND q.status IN ('convertida', 'aprobada')
          ORDER BY CASE WHEN q.client_id = p.client_id THEN 0 ELSE 1 END, q.id DESC
          LIMIT 1
        ), s.valor_cuota) AS "saleValorCuota"`)
        .addSelect(`COALESCE((
          SELECT q.total_cuotas
          FROM quotes q
          WHERE q.lot_id = p.lot_id
            AND q.deleted_at IS NULL
            AND q.status IN ('convertida', 'aprobada')
          ORDER BY CASE WHEN q.client_id = p.client_id THEN 0 ELSE 1 END, q.id DESC
          LIMIT 1
        ), s.total_cuotas) AS "saleTotalCuotas"`)
        .addSelect('c.full_name AS "clientName"')
        .addSelect('u.name AS "receivedByName"')
        .addSelect('au.name AS "approvedByName"'),
    );
    qb.orderBy('p.project_number', 'ASC').addOrderBy('p.id', 'ASC');
    const total = await qb.clone().getCount();

    // Conteos sobre TODO el filtro (no solo la página actual), para que las
    // StatCards "Total Venta" / "Pagos Pendiente" sean correctas con paginación.
    const distinctLots = await applyFilters(this.paymentRepo.createQueryBuilder('p'))
      .select('COUNT(DISTINCT p.lot_id)', 'count')
      .getRawOne();
    const pending = await applyFilters(this.paymentRepo.createQueryBuilder('p'))
      .andWhere("p.status = 'pendiente'")
      .select('COUNT(*)', 'count')
      .getRawOne();

    qb.offset((page - 1) * limit).limit(limit);
    const raw = await qb.getRawMany();
    const items = raw.map((r) => ({
      id: Number(r.p_id), projectNumber: Number(r.p_project_number), projectId: Number(r.p_project_id), lotId: Number(r.p_lot_id),
      clientId: r.p_client_id ? Number(r.p_client_id) : null,
      agentId: r.p_agent_id ? Number(r.p_agent_id) : null,
      type: r.p_type, amount: Number(r.p_amount),
      isExtraordinary: !!r.p_is_extraordinary, installmentAllocations: r.p_installment_allocations || [],
      concept: paymentConcept(r.p_type),
      conceptLabel: paymentConceptLabel(r.p_type),
      conceptRank: paymentConceptRank(r.p_type),
      stage: String(r.p_status) === 'pagado' ? 'pagado' : 'pendiente',
      dueDate: calendarDate(r.p_due_date), paymentMethod: r.p_payment_method,
      reference: r.p_reference, voucherUrl: r.p_voucher_url,
      voucherUrls: Array.isArray(r.p_voucher_urls) && r.p_voucher_urls.length
        ? Array.from({ length: 3 }, (_, index) => typeof r.p_voucher_urls[index] === 'string' ? r.p_voucher_urls[index] : '')
        : r.p_voucher_url ? [r.p_voucher_url, '', ''] : ['', '', ''],
      paidAt: r.p_paid_at, status: r.p_status, createdAt: r.p_created_at,
      note: r.p_note || null,
      lotCode: r.lotCode || null,
      lotAreaM2: r.lotAreaM2 != null ? Number(r.lotAreaM2) : null,
      salePrice: r.salePrice != null ? Number(r.salePrice) : null,
      cuotaInicial: r.saleCuotaInicial != null ? Number(r.saleCuotaInicial) : null,
      valorCuota: r.saleValorCuota != null ? Number(r.saleValorCuota) : null,
      totalCuotas: r.saleTotalCuotas != null ? Number(r.saleTotalCuotas) : null,
      clientName: r.clientName || null,
      receivedByName: r.receivedByName || null,
      exchangeRate: r.p_exchange_rate != null ? Number(r.p_exchange_rate) : null,
      amountUsd: r.p_amount_usd != null ? Number(r.p_amount_usd) : null,
      bankOperationNumber: r.p_bank_operation_number || null,
      receiptNumber: r.p_receipt_number || null,
      receiptValue: r.p_receipt_value != null ? Number(r.p_receipt_value) : null,
      approvalDocumentUrl: r.p_approval_document_url || null,
      receiptDocumentUrl: r.p_receipt_document_url || null,
      approvedAt: r.p_approved_at || null,
      approvedByName: r.approvedByName || null,
    }));

    return {
      items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)),
      distinctLots: Number(distinctLots?.count || 0),
      pendingCount: Number(pending?.count || 0),
    };
  }

  async edit(paymentId: number, dto: EditPaymentDto, actorId: number) {
    const saved = await this.dataSource.transaction(async manager => {
      const repo = manager.getRepository(PaymentEntity);
      const original = await repo.findOneBy({ id: paymentId });
      if (!original) throw new BadRequestException('Pago no encontrado.');
      await manager.getRepository(LotEntity).findOne({ where: { id: original.lotId }, lock: { mode: 'pessimistic_write' } });
      const payment = await repo.findOneOrFail({ where: { id: paymentId }, lock: { mode: 'pessimistic_write' } });
      if (payment.status === 'pagado' && !dto.paidAt && !payment.paidAt) throw new BadRequestException('Ingresa la fecha de pago.');
      const oldAmount = moneyCents(payment.amountUsd ?? payment.amount);
      const newAmount = moneyCents(dto.amount);
      const changedAmount = oldAmount !== newAmount;
      const nextIsExtraordinary = dto.isExtraordinary ?? !!payment.isExtraordinary;
      const extraordinaryChanged = nextIsExtraordinary !== !!payment.isExtraordinary;
      const oldAllocations = payment.installmentAllocations || [];
      const sale = await manager.getRepository(SaleEntity).findOne({
        where: { lotId: payment.lotId, ...(oldAllocations.length ? { id: oldAllocations[0].saleId } : {}) }, order: { id: 'DESC' },
      });
      const instRepo = manager.getRepository(SaleInstallmentEntity);
      if ((changedAmount || extraordinaryChanged) && oldAllocations.length && !sale) throw new BadRequestException('La venta del pago ya no esta disponible.');
      const schedule = sale ? await instRepo.find({ where: { saleId: sale.id }, order: { installmentNo: 'ASC' } }) : [];
      const payments = await repo.find({ where: { lotId: payment.lotId } });
      const others = payments.filter(item => Number(item.id) !== Number(payment.id));
      const previousCoverage = installmentCoverage(schedule, payments);
      const affected = new Set(previousCoverage.filter(row => row.applications.some(app => Number(app.payment.id) === paymentId))
        .map(row => Number(row.installment.id)));
      // Clear this payment's cached installment state before calculating its corrected contribution.
      const cleanSchedule = schedule.map(inst => affected.has(Number(inst.id)) || Number(inst.paymentId) === paymentId
        ? { ...inst, status: 'pendiente', paymentId: null } : inst);
      const concept = paymentConcept(payment.type);
      if ((changedAmount || extraordinaryChanged) && nextIsExtraordinary && (!sale || !['cuota', 'cuota_inicial'].includes(concept))) {
        throw new BadRequestException('El ingreso extraordinario solo se aplica a cuotas de una venta con cronograma.');
      }
      if (changedAmount || extraordinaryChanged) {
        if (nextIsExtraordinary && sale) {
          let initialPortion = 0;
          if (concept === 'cuota_inicial') {
            const registeredInitial = others.filter(item => paymentConcept(item.type) === 'cuota_inicial').reduce((sum, item) =>
              sum + moneyCents(item.amountUsd ?? item.amount) - (item.installmentAllocations || []).reduce((total, allocation) => total + moneyCents(allocation.amount), 0), 0);
            initialPortion = Math.min(newAmount, Math.max(0, moneyCents(sale.cuotaInicial) - registeredInitial));
          }
          const surplus = Math.max(0, newAmount - initialPortion) / 100;
          try {
            payment.installmentAllocations = surplus > 0 ? extraordinaryAllocation(cleanSchedule, others, surplus,
              dto.paidAt || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit' }).format(payment.paidAt || new Date()), concept === 'cuota_inicial') : [];
          } catch (error) { throw new BadRequestException(error instanceof Error ? error.message : 'No se pudo distribuir el pago.'); }
        } else if (concept === 'cuota' && sale) {
          const coverage = installmentCoverage(cleanSchedule, others);
          const previousInstallmentId = oldAllocations.find(item => item.kind === 'installment')?.installmentId;
          const dueDate = dto.dueDate || payment.dueDate;
          const target = coverage.find(row => row.availableCents > 0 && Number(row.installment.id) === Number(previousInstallmentId))
            || (!payment.isExtraordinary ? coverage.find(row => row.availableCents > 0 && affected.has(Number(row.installment.id))) : undefined)
            || coverage.find(row => row.availableCents > 0 && dueDate && String(row.installment.dueDate).slice(0, 10) === String(dueDate).slice(0, 10))
            || coverage.find(row => row.availableCents > 0);
          if (!target || newAmount > target.availableCents) throw new BadRequestException('El monto supera el saldo de esta cuota. Registra el excedente como pago extraordinario.');
          const inst = target.installment;
          payment.installmentAllocations = [{ saleId: Number(sale.id), installmentId: Number(inst.id), installmentNo: inst.installmentNo,
            dueDate: String(inst.dueDate).slice(0, 10), amount: dto.amount, kind: 'installment' }];
        }
        if (concept === 'cuota_inicial' && sale && !nextIsExtraordinary) {
          payment.installmentAllocations = [];
          const registeredInitial = others.filter(item => paymentConcept(item.type) === 'cuota_inicial').reduce((sum, item) =>
            sum + moneyCents(item.amountUsd ?? item.amount) - (item.installmentAllocations || []).reduce((total, allocation) => total + moneyCents(allocation.amount), 0), 0);
          if (registeredInitial + newAmount > moneyCents(sale.cuotaInicial)) throw new BadRequestException('El monto supera la cuota inicial de la venta.');
        }
        payment.amount = String(dto.amount);
        payment.amountUsd = String(dto.amount);
        if (nextIsExtraordinary || (payment.receiptValue != null && moneyCents(payment.receiptValue) === oldAmount)) payment.receiptValue = String(dto.amount);
      }
      payment.isExtraordinary = nextIsExtraordinary;
      if (extraordinaryChanged && nextIsExtraordinary) payment.receiptValue = String(dto.amount);
      if (dto.paidAt) payment.paidAt = new Date(`${dto.paidAt}T00:00:00-05:00`);
      if (dto.dueDate !== undefined) payment.dueDate = dto.dueDate || null;
      if (dto.note !== undefined) payment.note = dto.note;
      payment.paymentMethod = dto.paymentMethod;
      if (dto.reference !== undefined) payment.reference = dto.reference;
      if (dto.bankOperationNumber !== undefined) payment.bankOperationNumber = dto.bankOperationNumber;
      if (dto.receiptNumber !== undefined) payment.receiptNumber = dto.receiptNumber;
      if (dto.receiptValue !== undefined && !payment.isExtraordinary) payment.receiptValue = String(dto.receiptValue);
      const result = await repo.save(payment);
      if ((changedAmount || extraordinaryChanged) && sale) {
        for (const allocation of payment.installmentAllocations || []) affected.add(Number(allocation.installmentId));
        const coverage = installmentCoverage(cleanSchedule, [...others, payment]);
        for (const row of coverage.filter(item => affected.has(Number(item.installment.id)))) {
          const last = row.applications[row.applications.length - 1];
          await instRepo.update(row.installment.id, { status: row.reduced ? 'reducida' : row.paid ? 'pagado' : 'pendiente', paymentId: last ? last.payment.id : null as any });
        }
      }
      if (payment.status === 'pagado') {
        await this.ensurePaymentIncome(result, actorId, manager);
        await manager.getRepository(FinancialTransactionEntity).update({ paymentId: payment.id, type: 'ingreso' }, {
          amount: payment.amountUsd ?? payment.amount, txnDate: payment.paidAt!, paymentMethod: payment.paymentMethod,
        });
      }
      await manager.getRepository(AuditLogEntity).save({ userId: actorId, action: 'payment.edited', entity: 'payment', entityId: payment.id });
      return result;
    });
    this.gateway.emitToAll('payment.updated', saved);
    return saved;
  }

  async markPaid(paymentId: number) {
    const saved = await this.dataSource.transaction(async manager => {
      const repo = manager.getRepository(PaymentEntity);
      const payment = await repo.findOne({ where: { id: paymentId }, lock: { mode: 'pessimistic_write' } });
      if (!payment) return null;
      await this.linkPaidInstallment(payment, manager);
      payment.status = 'pagado'; payment.paidAt = payment.paidAt || new Date();
      const result = await repo.save(payment);
      await this.ensurePaymentIncome(result, undefined, manager);
      return result;
    });
    if (saved) this.gateway.emitToAll('payment.created', saved);
    return saved;
  }

  async approve(paymentId: number, dto: ApprovePaymentDto, actorId: number) {
    const saved = await this.dataSource.transaction(async manager => {
      const repo = manager.getRepository(PaymentEntity);
      const payment = await repo.findOne({ where: { id: paymentId }, lock: { mode: 'pessimistic_write' } });
      if (!payment) throw new BadRequestException('Pago no encontrado');
      await this.linkPaidInstallment(payment, manager);
      payment.status = 'pagado'; payment.paidAt = payment.paidAt || new Date();
      payment.bankOperationNumber = dto.bankOperationNumber; payment.receiptNumber = dto.receiptNumber;
      payment.receiptValue = String(payment.isExtraordinary ? payment.amountUsd ?? payment.amount : dto.receiptValue); payment.approvedBy = actorId; payment.approvedAt = new Date();
      const result = await repo.save(payment);
      await this.ensurePaymentIncome(result, actorId, manager);
      return result;
    });
    this.gateway.emitToAll('payment.created', saved);
    return saved;
  }

  private async mergeTinyFinalBalance(manager: EntityManager, schedule: SaleInstallmentEntity[], payments: PaymentEntity[]) {
    if (schedule.length < 2) return;
    const coverage = installmentCoverage(schedule, payments);
    const last = coverage.at(-1)!;
    const previous = coverage.at(-2)!;
    const cents = last.remainingCents;
    // An extraordinary payment can leave only a few cents in the final term.
    // Close a one-cent rounding tail; larger remainders stay payable in the
    // previous installment. Historical receipts stay unchanged.
    if (cents <= 0 || cents >= 100 || last.amortizedCents <= 0 || !previous.paid
      || last.applications.some(item => item.kind !== 'term_reduction' || item.payment.status !== 'pagado')
      || previous.applications.some(item => item.payment.status !== 'pagado')) return;
    const repo = manager.getRepository(SaleInstallmentEntity);
    // One cent after a paid term is rounding residue, not another payable cuota.
    // Keep receipts and the paid installment unchanged; close the tail as reduced.
    if (cents === 1) {
      await repo.update(last.installment.id, {
        amount: ((last.amountCents - cents) / 100).toFixed(2), status: 'reducida',
      });
      return;
    }
    await repo.update(previous.installment.id, {
      amount: ((previous.amountCents + cents) / 100).toFixed(2), status: 'pendiente',
    });
    await repo.update(last.installment.id, {
      amount: ((last.amountCents - cents) / 100).toFixed(2), status: 'reducida',
    });
  }

  private async linkPaidInstallment(payment: PaymentEntity, manager: EntityManager) {
    const installmentRepo = manager.getRepository(SaleInstallmentEntity);
    const saleRepo = manager.getRepository(SaleEntity);
    if (paymentConcept(payment.type) !== 'cuota' && !payment.installmentAllocations?.length) return;
    if (payment.installmentAllocations?.length) {
      await manager.getRepository(LotEntity).findOne({ where: { id: payment.lotId }, lock: { mode: 'pessimistic_write' } });
      const saleId = payment.installmentAllocations[0].saleId;
      const sale = await saleRepo.findOne({ where: { id: saleId, lotId: payment.lotId } });
      if (!sale) throw new BadRequestException('La venta del pago ya no esta disponible.');
      const schedule = await installmentRepo.find({ where: { saleId }, order: { installmentNo: 'ASC' } });
      const payments = await manager.getRepository(PaymentEntity).find({ where: { lotId: payment.lotId } });
      const confirmed = { ...payment, status: 'pagado' };
      const coverage = installmentCoverage(schedule, [...payments.filter(item => Number(item.id) !== Number(payment.id)), confirmed]);
      for (const allocation of payment.installmentAllocations) {
        const row = coverage.find(item => Number(item.installment.id) === Number(allocation.installmentId));
        if (!row || Number(allocation.saleId) !== Number(saleId)) throw new BadRequestException('La distribucion del pago no corresponde al cronograma.');
        await installmentRepo.update(row.installment.id, { status: row.reduced ? 'reducida' : row.paid ? 'pagado' : 'pendiente', paymentId: payment.id });
      }
      await this.mergeTinyFinalBalance(manager, schedule, [...payments.filter(item => Number(item.id) !== Number(payment.id)), confirmed]);
      return;
    }

    const linked = await installmentRepo.findOne({ where: { paymentId: payment.id } });
    if (linked) { await installmentRepo.update(linked.id, { status: 'pagado' }); return; }
    const sale = await saleRepo.findOne({ where: { lotId: payment.lotId }, order: { id: 'DESC' } });
    if (!sale) return;
    const schedule = await installmentRepo.find({ where: { saleId: sale.id }, order: { installmentNo: 'ASC' } });
    const number = Number(String(payment.reference || '').match(/cuota\s*(?:n[.\s]*)?(\d+)/i)?.[1] || 0);
    const match = schedule.find(inst => !inst.paymentId && inst.status !== 'pagado' &&
      ((payment.dueDate && String(payment.dueDate).slice(0, 10) === String(inst.dueDate).slice(0, 10)) || (number > 0 && number === inst.installmentNo)));
    if (match) await installmentRepo.update(match.id, { paymentId: payment.id, status: 'pagado' });
  }

  private async ensurePaymentIncome(payment: PaymentEntity, actorId?: number, manager?: EntityManager) {
    const txnRepo = manager ? manager.getRepository(FinancialTransactionEntity) : this.txnRepo;
    const lotRepo = manager ? manager.getRepository(LotEntity) : this.lotRepo;
    const clientRepo = manager ? manager.getRepository(ClientEntity) : this.clientRepo;
    const userRepo = manager ? manager.getRepository(UserEntity) : this.userRepo;
    const existing = await txnRepo.findOne({ where: { paymentId: payment.id, type: 'ingreso' } });
    if (existing) return existing;
    const lot = payment.lotId ? await lotRepo.findOne({ where: { id: payment.lotId } }) : null;
    const client = payment.clientId ? await clientRepo.findOne({ where: { id: payment.clientId } }) : null;
    const recorderId = payment.createdBy ?? actorId;
    const recordedBy = recorderId ? await userRepo.findOne({ where: { id: recorderId } }) : null;
    return txnRepo.save({
      projectId: payment.projectId,
      lotId: payment.lotId,
      clientId: payment.clientId,
      paymentId: payment.id,
      createdBy: actorId ?? payment.createdBy,
      lotLabel: lot?.code || null,
      clientLabel: client?.fullName || null,
      paymentMethod: payment.paymentMethod || null,
      paymentCategory: payment.type,
      classification: 'Venta de lote',
      agentName: recordedBy?.name || null,
      type: 'ingreso',
      category: payment.type,
      concept: `Pago ${payment.type} del lote ${lot?.code ?? ''}`,
      amount: payment.amountUsd ?? payment.amount,
      txnDate: payment.paidAt || new Date(),
    });
  }

  // Adjuntar/actualizar comprobante (voucher) mediante URL de subida previa
  async attachVoucher(paymentId: number, url: string) {
    return this.attachVoucherAtIndex(paymentId, url, 0);
  }

  async attachVoucherAtIndex(paymentId: number, url: string, index: number) {
    if (!Number.isInteger(index) || index < 0 || index > 2) throw new BadRequestException('El pago admite hasta 3 vouchers.');
    const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
    if (!payment) return null;
    const vouchers = Array.from({ length: 3 }, (_, slot) => payment.voucherUrls?.[slot] || '');
    if (!vouchers.some(Boolean) && payment.voucherUrl) vouchers[0] = payment.voucherUrl;
    vouchers[index] = url;
    payment.voucherUrls = vouchers;
    if (index === 0) payment.voucherUrl = url;
    const saved = await this.paymentRepo.save(payment);
    this.gateway.emitToAll('payment.updated', saved);
    return saved;
  }

  // Adjuntar el documento de aprobacion (Adj doc) mediante URL de subida previa
  async attachApprovalDoc(paymentId: number, url: string) {
    const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
    if (!payment) return null;
    payment.approvalDocumentUrl = url;
    const saved = await this.paymentRepo.save(payment);
    this.gateway.emitToAll('payment.updated', saved);
    return saved;
  }

  // Adjuntar la imagen de la boleta al registrar el pago (URL de subida previa).
  async attachReceiptDoc(paymentId: number, url: string) {
    const payment = await this.paymentRepo.findOne({ where: { id: paymentId } });
    if (!payment) return null;
    payment.receiptDocumentUrl = url;
    const saved = await this.paymentRepo.save(payment);
    this.gateway.emitToAll('payment.updated', saved);
    return saved;
  }

  // Métricas de caja: por medio de pago, por mes (pagado), ventas por mes y
  // morosidad por mes (para el gráfico de doble eje "Pagos vs Morosidad").
  async summary(projectId?: number, agentId?: number, scope?: ProjectScope) {
    const today = new Date().toISOString().slice(0, 10);
    const plus30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const scopePayments = (qb: any) => {
      scopeProjectQuery(qb, 'p', scope);
      if (projectId) qb.andWhere('p.project_id = :projectId', { projectId });
      if (agentId) qb.andWhere('p.agent_id = :agentId', { agentId });
      return qb;
    };
    const scopeSales = (qb: any) => {
      scopeProjectQuery(qb, 's', scope);
      if (projectId) qb.andWhere('s.project_id = :projectId', { projectId });
      if (agentId) qb.andWhere('s.agent_id = :agentId', { agentId });
      return qb;
    };

    const methodsQb = this.paymentRepo
      .createQueryBuilder('p')
      .select('COALESCE(p.payment_method, \'otro\')', 'method')
      .addSelect('COUNT(*)', 'total')
      .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount)),0)', 'monto')
      .where("p.status = 'pagado'");
    const methods: any = await scopePayments(methodsQb)
      .groupBy('p.payment_method')
      .orderBy('monto', 'DESC')
      .getRawMany();
    const byMonthQb = this.paymentRepo
      .createQueryBuilder('p')
      .select("to_char(p.paid_at AT TIME ZONE 'America/Lima', 'YYYY-MM')", 'month')
      .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount)),0)', 'monto')
      .where("p.status = 'pagado'");
    const byMonth: any = await scopePayments(byMonthQb)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany();

    // Este gráfico compara cohortes de ventas: la fecha de carga o de pago no
    // debe trasladar al año actual los importes de una venta histórica.
    const saleForPayment = `COALESCE(
      NULLIF(p.installment_allocations->0->>'saleId', '')::integer,
      (SELECT linked.id FROM sales linked
       WHERE linked.project_id = p.project_id AND linked.lot_id = p.lot_id
         AND (p.client_id IS NULL OR linked.client_id = p.client_id)
       ORDER BY linked.sale_date DESC, linked.id DESC LIMIT 1)
    )`;
    const paymentsBySaleMonthQb = this.paymentRepo
      .createQueryBuilder('p')
      .innerJoin(SaleEntity, 's', `s.id = ${saleForPayment}`)
      .select("to_char(s.sale_date, 'YYYY-MM')", 'month')
      .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount)),0)', 'monto')
      .where("p.status = 'pagado'");
    const paymentsBySaleMonth: any = await scopePayments(paymentsBySaleMonthQb)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany();

    // "Morosidad": se toma del cronograma de venta, no de pagos registrados,
    // porque las cuotas por cobrar existen aunque todavia no haya pago creado.
    const overdueByMonthQb = this.installmentRepo
      .createQueryBuilder('i')
      .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
      .select("to_char(i.due_date, 'YYYY-MM')", 'month')
      .addSelect('COALESCE(SUM(i.amount),0)', 'monto')
      .where("i.status <> 'pagado' AND i.due_date < CURRENT_DATE")
      .andWhere("s.approval_status IN ('pendiente','aprobada')");
    const overdueByMonth: any = await scopeSales(overdueByMonthQb)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany();
    const overdueBySaleMonthQb = this.installmentRepo
      .createQueryBuilder('i')
      .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
      .select("to_char(s.sale_date, 'YYYY-MM')", 'month')
      .addSelect('COALESCE(SUM(i.amount),0)', 'monto')
      .where("i.status <> 'pagado' AND i.due_date < CURRENT_DATE")
      .andWhere("s.approval_status IN ('pendiente','aprobada')");
    const overdueBySaleMonth: any = await scopeSales(overdueBySaleMonthQb)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany();

    // "Ventas por mes": monto de ventas aprobadas, agrupado por mes de venta.
    const salesByMonthQb = this.saleRepo
      .createQueryBuilder('s')
      .select("to_char(s.sale_date, 'YYYY-MM')", 'month')
      .addSelect('COALESCE(SUM(s.sale_price),0)', 'monto')
      .where("s.approval_status = 'aprobada'");
    const salesByMonth: any = await scopeSales(salesByMonthQb)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany();

    const [
      pendingCuotas,
      overdueCuotas,
      upcomingCuotas,
      totalSale,
      financing,
      financedCuotas,
      paidCuotas,
      initialPaid,
      receipts,
      paidLots,
    ] = await Promise.all([
      this.installmentRepo.createQueryBuilder('i')
        .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
        .where("i.status <> 'pagado'")
        .andWhere("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(i.amount),0)', 'amount')
        .getRawOne(),
      this.installmentRepo.createQueryBuilder('i')
        .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
        .where("i.status <> 'pagado' AND i.due_date < :today", { today })
        .andWhere("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(i.amount),0)', 'amount')
        .getRawOne(),
      this.installmentRepo.createQueryBuilder('i')
        .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
        .where("i.status <> 'pagado' AND i.due_date >= :today AND i.due_date <= :plus30", { today, plus30 })
        .andWhere("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(i.amount),0)', 'amount')
        .getRawOne(),
      this.saleRepo.createQueryBuilder('s')
        .where("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(s.sale_price),0)', 'amount')
        .getRawOne(),
      this.saleRepo.createQueryBuilder('s')
        .where("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COALESCE(SUM(s.financing_base),0)', 'amount')
        .getRawOne(),
      this.installmentRepo
        .createQueryBuilder('i')
        .innerJoin(SaleEntity, 's', 's.id = i.sale_id')
        .where("s.approval_status IN ('pendiente','aprobada')")
        .andWhere(projectId ? 's.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 's.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('s', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .getRawOne(),
      this.paymentRepo.createQueryBuilder('p')
        .where("p.type = 'cuota' AND p.status = 'pagado'")
        .andWhere(projectId ? 'p.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount)),0)', 'amount')
        .getRawOne(),
      this.paymentRepo.createQueryBuilder('p')
        .where("p.type IN ('reserva','adelanto','cuota_inicial','primera_cuota') AND p.status = 'pagado'")
        .andWhere(projectId ? 'p.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount)),0)', 'amount')
        .getRawOne(),
      this.paymentRepo.createQueryBuilder('p')
        .where("(NULLIF(TRIM(COALESCE(p.receipt_number, '')), '') IS NOT NULL OR NULLIF(TRIM(COALESCE(p.receipt_document_url, '')), '') IS NOT NULL)")
        .andWhere(projectId ? 'p.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
        .select('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(COALESCE(p.amount_usd, p.amount, p.receipt_value)),0)', 'amount')
        .getRawOne(),
      this.paymentRepo.createQueryBuilder('p')
        .where("p.type IN ('cuota','reserva','adelanto','cuota_inicial','primera_cuota') AND p.status = 'pagado'")
        .andWhere(projectId ? 'p.project_id = :projectId' : '1=1', { projectId })
        .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
        .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
        .select('COUNT(DISTINCT p.lot_id)', 'count')
        .getRawOne(),
    ]);

    const pendingAmount = Number(pendingCuotas?.amount || 0);
    const overdueAmount = Number(overdueCuotas?.amount || 0);
    const metrics = {
      pendingCuotas: Number(pendingCuotas?.count || 0),
      pendingAmount,
      overduePayments: Number(overdueCuotas?.count || 0),
      overdueAmount,
      delinquencyRate: pendingAmount > 0 ? (overdueAmount / pendingAmount) * 100 : 0,
      upcomingPayments: Number(upcomingCuotas?.count || 0),
      upcomingAmount: Number(upcomingCuotas?.amount || 0),
      totalSaleLots: Number(totalSale?.count || 0),
      totalSaleAmount: Number(totalSale?.amount || 0),
      initialPaymentCount: Number(initialPaid?.count || 0),
      initialPaymentAmount: Number(initialPaid?.amount || 0),
      financingAmount: Number(financing?.amount || 0),
      financedCuotas: Number(financedCuotas?.count || 0),
      paidCuotas: Number(paidCuotas?.count || 0),
      paidCuotasAmount: Number(paidCuotas?.amount || 0),
      paidLots: Number(paidLots?.count || 0),
      receiptCount: Number(receipts?.count || 0),
      receiptAmount: Number(receipts?.amount || 0),
    };

    return {
      methods: (methods || []).map((r: any) => ({ method: r.method, total: Number(r.total || 0), monto: Number(r.monto || 0) })),
      byMonth: (byMonth || []).map((r: any) => ({ month: r.month, monto: Number(r.monto || 0) })),
      paymentsBySaleMonth: (paymentsBySaleMonth || []).map((r: any) => ({ month: r.month, monto: Number(r.monto || 0) })),
      overdueByMonth: (overdueByMonth || []).map((r: any) => ({ month: r.month, monto: Number(r.monto || 0) })),
      overdueBySaleMonth: (overdueBySaleMonth || []).map((r: any) => ({ month: r.month, monto: Number(r.monto || 0) })),
      salesByMonth: (salesByMonth || []).map((r: any) => ({ month: r.month, monto: Number(r.monto || 0) })),
      metrics,
    };
  }

  // Alertas: cuotas vencidas y próximas a vencer (7 días)
  async alerts(scope?: ProjectScope, agentId?: number) {
    const today = new Date().toISOString().slice(0, 10);
    const plus7 = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const overdue = await this.paymentRepo
      .createQueryBuilder('p')
      .where('p.status = :s AND p.due_date < :today', { s: 'pendiente', today })
      .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
      .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
      .getMany();
    const upcoming = await this.paymentRepo
      .createQueryBuilder('p')
      .where('p.status = :s AND p.due_date >= :today AND p.due_date <= :plus7', { s: 'pendiente', today, plus7 })
      .andWhere(projectScopeSql('p', scope), projectScopeParameters(scope))
      .andWhere(agentId ? 'p.agent_id = :agentId' : '1=1', { agentId })
      .getMany();
    return { overdue, upcoming };
  }
}
