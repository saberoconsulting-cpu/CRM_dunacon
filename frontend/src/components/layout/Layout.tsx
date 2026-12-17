'use client';
import { type CSSProperties, ReactNode, useEffect, useMemo, useState, useRef } from 'react';
import { createPortal } from 'react-dom';
import { usePathname, useRouter } from 'next/navigation';
import {
  FiAward,
  FiBell,
  FiCheckCircle,
  FiChevronLeft,
  FiChevronRight,
  FiClock,
  FiCreditCard,
  FiFileText,
  FiHome,
  FiLayers,
  FiLock,
  FiUnlock,
  FiLogOut,
  FiMap,
  FiMenu,
  FiPieChart,
  FiRefreshCw,
  FiRotateCcw,
  FiSettings,
  FiTag,
  FiTrash2,
  FiUser,
  FiUserCheck,
  FiUsers,
  FiVolume2,
} from 'react-icons/fi';
import { api, clearSession, getSessionUser, getToken } from '@/lib/api';
import { toast } from '@/components/ui/ui';
import { useCurrencyStoreSync } from '@/lib/currency';
import { getSocket } from '@/lib/socket';
import { BRAND, User, UserRole } from '@/lib/types';
import ProjectDocuments from '@/components/features/projects/ProjectDocuments';
import CurrencyToggle from '@/components/ui/CurrencyToggle';
import styles from './Layout.module.css';
import { lockProjectControls } from '@/lib/project-readonly';
import { ProjectEditAccessContext, ProjectReadonlyContext } from '@/lib/project-readonly-context';

interface NavItem {
  href: string;
  label: string;
  /** Etiqueta corta para el sidebar colapsado y el header en móvil. */
  shortLabel?: string;
  icon: JSX.Element;
  roles: UserRole[];
  key?: string;
  number?: number;
  soon?: boolean;
}

const roleLabel = (role?: string) => role === 'admin' ? 'Gerente' : role === 'agent' ? 'Agente comercial' : role === 'superadmin' ? 'Super Admin' : (role || '');

const GLOBAL_NAV: NavItem[] = [
  { href: '/dashboard', label: 'Dashboard general', shortLabel: 'Dashboard', icon: <FiHome />, roles: ['superadmin', 'admin', 'agent'] },
  { href: '/projects', label: 'Proyectos', icon: <FiMap />, roles: ['superadmin', 'admin', 'agent'] },
];

const GLOBAL_END_NAV: NavItem[] = [
  { href: '/agents', label: 'Agentes', icon: <FiAward />, roles: ['superadmin', 'admin'] },
  { href: '/users', label: 'Usuarios', icon: <FiUserCheck />, roles: ['superadmin', 'admin'] },
  { href: '/settings', label: 'Configuracion', icon: <FiSettings />, roles: ['superadmin'] },
];

function projectNav(projectId: number): NavItem[] {
  return [
    { key: 'dashboard', number: 1, href: `/projects/${projectId}`, label: 'Dashboard', icon: <FiHome />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'lots', number: 2, href: `/projects/${projectId}/lots`, label: 'Lotizacion', icon: <FiLayers />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'plan', number: 3, href: `/projects/${projectId}/plan-editor`, label: 'Plano', icon: <FiMap />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'quotes', number: 4, href: `/projects/${projectId}/quotes`, label: 'Cotizaciones', icon: <FiFileText />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'sales', number: 5, href: `/projects/${projectId}/sales`, label: 'Ventas', icon: <FiTag />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'payments', number: 6, href: `/projects/${projectId}/payments`, label: 'Pagos de lotes', icon: <FiCreditCard />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'accounting', number: 7, href: `/projects/${projectId}/accounting`, label: 'Contabilidad', icon: <FiFileText />, roles: ['superadmin', 'admin'] },
    { key: 'finances', number: 8, href: `/projects/${projectId}/finances`, label: 'Finanzas', icon: <FiPieChart />, roles: ['superadmin', 'admin'] },
    { key: 'campaigns', number: 9, href: `/projects/${projectId}/campaigns`, label: 'Campanas', icon: <FiVolume2 />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'clients', number: 10, href: `/projects/${projectId}/clients`, label: 'Clientes y leads', icon: <FiUsers />, roles: ['superadmin', 'admin', 'agent'] },
    { key: 'banking', number: 11, href: `/projects/${projectId}/bank-accounts`, label: 'Cuentas y bancos', icon: <FiCreditCard />, roles: ['superadmin', 'admin'] },
    { key: 'construction-budget', number: 12, href: `/projects/${projectId}/construction-budget`, label: 'Presupuesto de obra', icon: <FiLayers />, roles: ['superadmin', 'admin'] },
    { key: 'income-statement', number: 13, href: `/projects/${projectId}/income-statement`, label: 'Estado de resultados', icon: <FiPieChart />, roles: ['superadmin', 'admin'] },
    { key: 'cashflow', number: 14, href: `/projects/${projectId}/cashflow`, label: 'Flujo de caja', icon: <FiPieChart />, roles: ['superadmin', 'admin'] },
  ];
}

function readSidebarPreference() {
  try {
    return localStorage.getItem('crm_sidebar_collapsed') === '1';
  } catch {
    return false;
  }
}

function writeSidebarPreference(collapsed: boolean) {
  try {
    localStorage.setItem('crm_sidebar_collapsed', collapsed ? '1' : '0');
  } catch {}
}

export default function Layout({ children, title, titleLogoUrl }: { children: ReactNode; title?: string; titleLogoUrl?: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const [user, setUser] = useState<User | null>(null);
  const [sessionLocked, setSessionLocked] = useState<boolean | null>(true);
  const [lockError, setLockError] = useState('');
  const projectContentRef = useRef<HTMLElement>(null);
  const [lockBusy, setLockBusy] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [pendingApp, setPendingApp] = useState<{ count: number; rows: any[] }>({ count: 0, rows: [] });
  const [bellOpen, setBellOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [deletedProjects, setDeletedProjects] = useState<any[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [purgeTarget, setPurgeTarget] = useState<any | null>(null);
  const [purging, setPurging] = useState(false);
  const [activeProject, setActiveProject] = useState<{ id: number; name: string; logoImageUrl?: string | null } | null>(null);
  const [projectDocumentsOpen, setProjectDocumentsOpen] = useState(false);
  const [moduleAccess, setModuleAccess] = useState<Record<number, string[] | null>>({});
  const { currency, setCurrency } = useCurrencyStoreSync();
  const activeProjectId = useMemo(() => {
    const match = pathname.match(/^\/projects\/(\d+)/);
    return match ? Number(match[1]) : null;
  }, [pathname]);

  useEffect(() => {
    if (!activeProjectId || sessionLocked === false || !projectContentRef.current) return;
    return lockProjectControls(projectContentRef.current);
  }, [activeProjectId, sessionLocked, pathname]);

  useEffect(() => {
    setSessionLocked(true);
    setLockError('');
    if (!user || !activeProjectId) return;
    let active = true;
    const refresh = () => api.get<{ locked: boolean }>(`/auth/session-lock?projectId=${activeProjectId}`)
      .then((data) => { if (active) { setSessionLocked(data.locked); setLockError(''); } })
      .catch(() => { if (active) setLockError('No se pudo consultar el candado. Comprueba que el backend esté actualizado y vuelve a intentarlo.'); });
    refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 30000);
    return () => { active = false; window.removeEventListener('focus', refresh); window.clearInterval(timer); };
  }, [user, activeProjectId]);

  async function toggleSessionLock() {
    if (lockBusy || sessionLocked === null || !activeProjectId) return;
    setLockBusy(true);
    try {
      const data = await api.post<{ locked: boolean }>('/auth/session-lock', { locked: !sessionLocked, projectId: activeProjectId });
      setSessionLocked(data.locked);
      setLockError('');
      toast(data.locked ? 'Candado activado: sesión de solo lectura.' : 'Candado desactivado: ya puedes realizar cambios.');
    } catch (error: any) {
      setLockError('No se pudo cambiar el candado. ' + (error.message || 'Comprueba la conexión con el servidor.'));
      toast(error.message || 'No se pudo cambiar el candado.', 'err');
    } finally {
      setLockBusy(false);
    }
  }

  async function enableProjectEditing() {
    if (sessionLocked === false) return;
    if (!activeProjectId || lockBusy) throw new Error('Espera a que termine de consultarse el candado.');
    setLockBusy(true);
    try {
      const data = await api.post<{ locked: boolean }>('/auth/session-lock', { locked: false, projectId: activeProjectId });
      if (data.locked) throw new Error('No se pudo habilitar la edición del proyecto.');
      setSessionLocked(false); setLockError('');
    } finally { setLockBusy(false); }
  }

  useEffect(() => {
    setCollapsed(readSidebarPreference());
  }, []);

  useEffect(() => {
    const sessionUser = getSessionUser();
    if (!sessionUser) {
      router.push('/login');
      return;
    }
    setUser(sessionUser);
  }, [router]);

  useEffect(() => {
    if (!activeProjectId) {
      setActiveProject(null);
      return;
    }

    const loadActiveProject = () => {
      api.get<any>(`/projects/${activeProjectId}`)
        .then((project) => setActiveProject({ id: activeProjectId, name: project?.name || `Proyecto ${activeProjectId}`, logoImageUrl: project?.logoImageUrl || null }))
        .catch(() => setActiveProject({ id: activeProjectId, name: `Proyecto ${activeProjectId}` }));
    };

    loadActiveProject();
    // Escucha el evento que emite la pantalla del proyecto al cambiar el logo,
    // para que el sidebar y el header se actualicen sin recargar la pagina.
    window.addEventListener('project-logo-updated', loadActiveProject);
    return () => window.removeEventListener('project-logo-updated', loadActiveProject);
  }, [activeProjectId]);

  useEffect(() => {
    if (!user) return undefined;
    const canManage = user.role === 'superadmin' || user.role === 'admin';

    async function refreshApprovals() {
      if (!canManage) return;
      try {
        const query = activeProjectId ? `?projectId=${activeProjectId}` : '';
        const data: any = await api.get<any>(`/sales/pending${query}`);
        const rows: any[] = Array.isArray(data) ? data : (data?.items || []);
        const pending = rows.filter((row: any) => (row.approvalStatus || row.status || 'pendiente') === 'pendiente');
        setPendingApp({ count: pending.length, rows: pending });
      } catch {}
    }

    refreshApprovals();
    const token = getToken();
    if (!token || !canManage) return undefined;

    const socket = getSocket(token);
    const events = ['sale.created', 'lot.updated', 'approval.created'];
    const listener = () => { refreshApprovals(); setBellOpen(false); };
    events.forEach((event) => socket.on(event as any, listener as any));
    return () => { events.forEach((event) => socket.off(event as any, listener as any)); };
  }, [user, activeProjectId]);

  useEffect(() => {
    if (!user) return;
    api.get<any>('/users/access')
      .then((data) => {
        const next: Record<number, string[] | null> = {};
        for (const row of data?.projects || []) next[Number(row.projectId)] = Array.isArray(row.modules) ? row.modules : null;
        setModuleAccess(next);
      })
      .catch(() => setModuleAccess({}));
  }, [user]);

  if (!user) return null;

  const canManage = user.role === 'superadmin' || user.role === 'admin';
  const isProjectContext = activeProjectId != null;
  const projectAllowedModules = activeProjectId ? moduleAccess[activeProjectId] : null;
  const visiblePrimary = (isProjectContext ? projectNav(activeProjectId) : GLOBAL_NAV)
    .filter((item) => item.roles.includes(user.role))
    .filter((item) => !isProjectContext || user.role === 'superadmin' || !Array.isArray(projectAllowedModules) || projectAllowedModules.includes(item.key || ''));
  const visibleEnd = isProjectContext ? [] : GLOBAL_END_NAV.filter((item) => item.roles.includes(user.role));
  const showLabels = drawerOpen || !collapsed;
  const sidebarWidth = collapsed ? 76 : 248;
  const userInitial = user.name?.trim()?.charAt(0)?.toUpperCase() || user.email?.charAt(0)?.toUpperCase() || 'U';
  const activeProjectSection = visiblePrimary.find((item) => isActive(item.href))?.label || title || 'Proyecto';
  // Como en el menu de proyecto: el titulo del header es el mismo nombre que
  // tiene el item activo del menu (antes solo para /projects/[id], ahora
  // tambien para el menu general: Dashboard general, Proyectos, Agentes...).
  const activeNavItem = visiblePrimary.find((item) => isActive(item.href)) || visibleEnd.find((item) => isActive(item.href));
  const headerTitle = activeNavItem?.label || title || (isProjectContext ? 'Proyecto' : 'Dashboard general');
  const headerTitleMobile = activeNavItem?.shortLabel || activeNavItem?.label || title || 'Dashboard general';
  const headerTitleLogo = titleLogoUrl || (isProjectContext && activeProject?.logoImageUrl ? activeProject.logoImageUrl : null);
  const showHeaderCurrency = true;

  function isActive(href: string) {
    if (href.startsWith('#')) return false;
    if (/^\/projects\/\d+$/.test(href)) return pathname === href;
    return pathname === href || pathname.startsWith(href + '/');
  }

  function navigate(href: string) {
    if (href.startsWith('#')) return;
    router.push(href);
    setDrawerOpen(false);
  }

  function logout() {
    clearSession();
    router.push('/login');
  }

  function toggleCollapsed() {
    setCollapsed((current) => {
      const next = !current;
      writeSidebarPreference(next);
      return next;
    });
  }

  function goToPendingSale(sale: any) {
    setBellOpen(false);
    navigate(sale?.projectId ? `/projects/${sale.projectId}/sales` : '/projects');
  }

  async function loadDeletedProjects() {
    setHistoryLoading(true);
    try {
      const data: any = await api.get<any>('/projects/history');
      setDeletedProjects(Array.isArray(data) ? data : (data?.items || []));
    } catch {
      setDeletedProjects([]);
    } finally {
      setHistoryLoading(false);
    }
  }

  async function restaurarProyecto(id: number) {
    try {
      await api.post(`/projects/restore/${id}`);
      setDeletedProjects((prev) => prev.filter((p) => Number(p.id) !== Number(id)));
      toast('Proyecto restaurado');
    } catch (e: any) {
      toast(e.message, 'err');
    }
  }

  async function eliminarDefinitivo(id: number) {
    setPurging(true);
    try {
      const result = await api.post<{ pendingAssets?: number }>(`/projects/purge/${id}`);
      setDeletedProjects((prev) => prev.filter((p) => Number(p.id) !== Number(id)));
      if (!result.pendingAssets) setPurgeTarget(null);
      toast(result.pendingAssets ? `Proyecto eliminado. Quedaron ${result.pendingAssets} archivos por limpiar; reintenta la eliminación definitiva.` : 'Proyecto eliminado definitivamente', result.pendingAssets ? 'err' : undefined);
    } catch (e: any) {
      toast(e.message, 'err');
    } finally {
      setPurging(false);
    }
  }

  function GlobalNavButton({ item }: { item: NavItem }) {
    const active = isActive(item.href);
    const badge = item.href.endsWith('/sales') && pendingApp.count > 0;

    return (
      <button
        type="button"
        onClick={() => navigate(item.href)}
        title={!showLabels ? item.label : undefined}
        className={`relative w-full overflow-hidden rounded-md text-sm transition-colors ${showLabels ? 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 px-3 text-left' : 'flex items-center justify-center px-0'} ${active ? 'text-white shadow-sm' : 'text-[#374151] hover:bg-[#F3F4F6]'}`}
        style={{ height: 38, fontWeight: active ? 600 : 500, background: active ? BRAND.blue : undefined }}
      >
        <span className="grid w-5 shrink-0 place-items-center" style={{ fontSize: 16 }}>{item.icon}</span>
        {showLabels && <span className="min-w-0 truncate text-left">{item.label}</span>}
        {badge && (
          <span className={`${showLabels ? '' : 'absolute right-1 top-1'} grid h-5 min-w-5 place-items-center rounded-full px-1 text-[10px] font-bold text-white`} style={{ background: active ? BRAND.blueDark : BRAND.blue }}>
            {pendingApp.count}
          </span>
        )}
      </button>
    );
  }

  function ProjectNavButton({ item }: { item: NavItem }) {
    const active = isActive(item.href);
    const badge = item.href.endsWith('/sales') && pendingApp.count > 0;
    const disabled = !!item.soon;

    return (
      <button
        type="button"
        onClick={() => navigate(item.href)}
        disabled={disabled}
        title={!showLabels ? item.label : undefined}
        className={`relative w-full overflow-hidden rounded-md text-sm transition-colors ${showLabels ? 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 px-3 text-left' : 'flex items-center justify-center px-0'} ${disabled ? 'cursor-not-allowed text-slate-400' : active ? 'text-white shadow-sm' : 'text-[#374151] hover:bg-[#F3F4F6]'}`}
        style={{ height: 38, fontWeight: active ? 600 : 500, background: active && !disabled ? BRAND.blue : undefined }}
      >
        <span className="grid w-5 shrink-0 place-items-center" style={{ fontSize: 16 }}>{item.icon}</span>
        {showLabels && <span className="min-w-0 truncate text-left">{item.label}</span>}
        {showLabels && disabled && <span className="shrink-0 text-[10px] font-semibold uppercase text-slate-400">Proximamente</span>}
        {badge && !disabled && (
          <span className={`${showLabels ? '' : 'absolute right-1 top-1'} grid h-5 min-w-5 place-items-center rounded-full px-1 text-[10px] font-bold text-white`} style={{ background: active ? BRAND.blueDark : BRAND.blue }}>
            {pendingApp.count}
          </span>
        )}
      </button>
    );
  }

  function NotificationMenu({ inline = false }: { inline?: boolean }) {
    const [mounted, setMounted] = useState(false);
    useEffect(() => { setMounted(true); }, []);
    const panelContent = (
      <>
        <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: BRAND.border }}>
          <span className="text-sm font-semibold">Separaciones por aprobar</span>
          <span className="badge bg-softblue" style={{ color: BRAND.blue }}>{pendingApp.count}</span>
        </div>
        <div className="divide-y">
          {pendingApp.rows.slice(0, 15).map((sale) => (
            <button key={sale.id} onClick={() => goToPendingSale(sale)}
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-slate-50">
              <span className="truncate text-sm">Lote {sale.lotCode ? sale.lotCode : `#${sale.lotId ?? '-'}`}</span>
              <span className="badge bg-softblue text-[11px]" style={{ color: BRAND.blueDark }}>Pendiente</span>
            </button>
          ))}
        </div>
        {pendingApp.rows.length === 0 && (
          <p className="flex flex-col items-center gap-1.5 px-4 py-8 text-center text-sm text-slate-400">
            <FiCheckCircle style={{ fontSize: 20 }} /> Sin separaciones pendientes
          </p>
        )}
        {pendingApp.rows.length > 0 && (
          <div className="border-t px-3 py-2.5" style={{ borderColor: BRAND.border }}>
            <button className="btn-primary w-full justify-center" onClick={() => goToPendingSale(pendingApp.rows[0])}>Ir a revisar y aprobar</button>
          </div>
        )}
      </>
    );

    return (
      <div className="relative">
        <button
          type="button"
          onClick={() => setBellOpen((value) => !value)}
          aria-label="Notificaciones"
          title="Notificaciones"
          className={inline
            ? 'flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm text-[#374151] transition-colors hover:bg-[#F3F4F6]'
            : 'relative grid h-8 w-7 place-items-center rounded-md text-[#6B7280] hover:bg-slate-50 hover:text-[#171717] md:h-auto md:w-auto md:p-1'}
        >
          <span className="relative grid w-5 shrink-0 place-items-center" style={{ fontSize: 16 }}>
            <FiBell />
            {canManage && pendingApp.count > 0 && (
              <span className="absolute -right-2 -top-1 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-bold text-white" style={{ background: BRAND.blue }}>{pendingApp.count}</span>
            )}
          </span>
          {inline && <span className="min-w-0 truncate">Notificaciones</span>}
        </button>
        {bellOpen && inline && mounted && createPortal(
          <>
            <div className="fixed inset-0 z-[70]" onClick={() => setBellOpen(false)} />
            <div
              className="fixed inset-x-3 bottom-3 z-[80] max-h-[60vh] overflow-auto rounded-lg border bg-white shadow-2xl"
              style={{ borderColor: BRAND.border }}
            >
              {panelContent}
            </div>
          </>,
          document.body,
        )}
        {bellOpen && !inline && mounted && createPortal(
          <>
            <div className="fixed inset-0 z-[70] bg-black/35 md:hidden" onClick={() => setBellOpen(false)} />
            <div
              className="fixed inset-x-3 bottom-3 z-[80] max-h-[70dvh] overflow-auto rounded-2xl border bg-white shadow-2xl md:hidden"
              style={{ borderColor: BRAND.border }}
            >
              {panelContent}
            </div>
          </>,
          document.body,
        )}
        {bellOpen && !inline && (
          <>
            <div className="fixed inset-0 z-40 hidden md:block" onClick={() => setBellOpen(false)} />
            <div
              className="absolute right-0 top-11 z-50 hidden max-h-[70vh] w-[min(20rem,calc(100vw-2rem))] overflow-auto rounded-lg border bg-white shadow-2xl md:block"
              style={{ borderColor: BRAND.border }}
            >
              {panelContent}
            </div>
          </>
        )}
      </div>
    );
  }

  const sidebar = (
    <aside
      className={`${styles.mobileMenu} ${drawerOpen ? 'translate-x-0' : '-translate-x-full'} fixed inset-y-0 left-0 z-30 flex w-[min(70vw,240px)] flex-col border-r bg-white shadow-2xl transition-[transform,width] duration-200 md:static md:translate-x-0 md:shadow-none`}
      style={{ borderColor: BRAND.border, width: drawerOpen ? undefined : sidebarWidth, '--mobile-menu-items': visiblePrimary.length + visibleEnd.length + (isProjectContext ? 1 : 2) } as CSSProperties}
    >
      {isProjectContext ? (
        <div className={`${styles.menuBrand} shrink-0 border-b p-2`} style={{ borderColor: BRAND.border }}>
          {showLabels ? (
            <div className="flex h-11 items-center gap-1.5">
              <span className="w-8 shrink-0" aria-hidden="true" />
              <button
                type="button"
                onClick={() => navigate('/dashboard')}
                className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-md hover:bg-[#F3F4F6]"
                title="Dunacon - ir al inicio"
              >
                <img
                  src="/logo/dunacon.png"
                  alt="Dunacon"
                  className="h-11 w-auto max-w-full object-contain mr-3"
                />
              </button>
              <button
                type="button"
                onClick={toggleCollapsed}
                className="grid h-8 w-8 shrink-0 place-items-center rounded-md border bg-white text-[#374151] transition-colors hover:bg-[#F3F4F6]"
                style={{ borderColor: BRAND.border }}
                aria-label="Contraer menu"
                title="Contraer menu"
              >
                <FiChevronLeft />
              </button>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-1.5">
              <button
                type="button"
                onClick={() => navigate('/dashboard')}
                className="grid h-9 w-full place-items-center overflow-hidden rounded-md hover:bg-[#F3F4F6]"
                title="Dunacon - ir al inicio"
              >
                <img
                  src="/logo/dunacon.png"
                  alt="Dunacon"
                  className="h-8 max-w-10 object-contain"
                />
              </button>
              <button
                type="button"
                onClick={toggleCollapsed}
                className="grid h-8 w-full place-items-center rounded-md border bg-white text-[#374151] transition-colors hover:bg-[#F3F4F6]"
                style={{ borderColor: BRAND.border }}
                title="Expandir menu"
                aria-label="Expandir menu"
              >
                <FiChevronRight />
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className={`${styles.menuBrand} flex h-14 shrink-0 items-center justify-center border-b px-2`} style={{ borderColor: BRAND.border }}>
          <img src="/logo/dunacon.png" alt="Dunacon" className={`${showLabels ? 'h-11 w-auto mr-3' : 'h-8 max-w-10 object-contain'}`} />
        </div>
      )}

      <nav className="flex-1 overflow-y-auto px-3 py-4">
        <ul className={isProjectContext ? 'space-y-1' : 'space-y-0.5'}>
          {visiblePrimary.map((item) => (
            <li key={`${item.number || item.href}-${item.href}`}>
              {isProjectContext ? <ProjectNavButton item={item} /> : <GlobalNavButton item={item} />}
            </li>
          ))}
        </ul>

        {visibleEnd.length > 0 && (
          <>
            <div className={`${styles.menuDivider} mb-1.5 mt-4 border-t pt-3 ${showLabels ? 'px-3' : 'px-1'}`} style={{ borderColor: BRAND.border }}>
              {showLabels && <p className="text-[11px] font-semibold tracking-wide" style={{ color: BRAND.muted }}>GENERAL</p>}
            </div>
            <ul className="space-y-0.5">
              {visibleEnd.map((item) => <li key={item.href}><GlobalNavButton item={item} /></li>)}
            </ul>
          </>
        )}

        <div className="md:hidden">
          <div className={`${styles.menuDivider} mb-1.5 mt-4 border-t pt-3 ${showLabels ? 'px-3' : 'px-1'}`} style={{ borderColor: BRAND.border }}>
            {showLabels && <p className="text-[11px] font-semibold tracking-wide" style={{ color: BRAND.muted }}>NOTIFICACIONES</p>}
          </div>
          <ul className="space-y-0.5">
            <li><NotificationMenu inline /></li>
          </ul>
        </div>

        {!isProjectContext && (
          <>
            <div className={`${styles.menuDivider} mb-1.5 mt-4 border-t pt-3 ${showLabels ? 'px-3' : 'px-1'}`} style={{ borderColor: BRAND.border }}>
              {showLabels && <p className="text-[11px] font-semibold tracking-wide" style={{ color: BRAND.muted }}>CUENTA</p>}
            </div>
            <button
              type="button"
              onClick={() => navigate('/profile')}
              title={!showLabels ? 'Perfil' : undefined}
              className={`w-full overflow-hidden rounded-md text-sm ${showLabels ? 'grid grid-cols-[1.25rem_minmax(0,1fr)] items-center gap-3 px-3 text-left' : 'flex items-center justify-center px-0'} ${isActive('/profile') ? 'text-white shadow-sm' : 'text-[#374151] hover:bg-[#F3F4F6]'}`}
              style={{ height: 38, fontWeight: 500, background: isActive('/profile') ? BRAND.blue : undefined }}
            >
              <span className="grid w-5 shrink-0 place-items-center" style={{ fontSize: 16 }}><FiUser /></span>
              {showLabels && <span className="min-w-0 truncate text-left">Perfil</span>}
            </button>
          </>
        )}
      </nav>

      <div className={`${styles.menuFooter} shrink-0 space-y-2 border-t px-3 py-3`} style={{ borderColor: BRAND.border }}>
        {!isProjectContext && (
          <button
            type="button"
            onClick={toggleCollapsed}
            className="hidden w-full items-center justify-center rounded-md border bg-white text-[#6B7280] transition-colors hover:bg-[#F8FAFC] hover:text-[#1877F2] md:flex"
            style={{ height: 32, borderColor: BRAND.border }}
            aria-label={collapsed ? 'Expandir menu' : 'Contraer menu'}
            title={collapsed ? 'Expandir menu' : 'Contraer menu'}
          >
            {collapsed ? <FiChevronRight /> : <FiChevronLeft />}
          </button>
        )}
        <div className={`flex items-center ${showLabels ? 'gap-2.5 px-2' : 'justify-center px-0'}`}>
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-softblue font-semibold" style={{ color: BRAND.blue, fontSize: 13 }}>{userInitial}</span>
          {showLabels && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-semibold" style={{ color: BRAND.ink }}>{user.name}</span>
              <span className="block truncate text-[11px]" style={{ color: BRAND.muted }}>{roleLabel(user.role)}</span>
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={logout}
          title={!showLabels ? 'Cerrar sesion' : undefined}
          className={`w-full rounded-md text-sm text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#1877F2] ${showLabels ? 'grid grid-cols-[1.25rem_minmax(0,1fr)] items-center gap-3 px-3 text-left' : 'flex items-center justify-center px-0'}`}
          style={{ height: 34 }}
        >
          <span className="grid w-5 shrink-0 place-items-center" style={{ fontSize: 16 }}><FiLogOut /></span>
          {showLabels && <span className="min-w-0 truncate text-left">Cerrar sesion</span>}
        </button>
      </div>
    </aside>
  );

  return (
    <div className="flex h-screen overflow-hidden bg-canvas">
      {sidebar}
      {drawerOpen && <div className="fixed inset-0 z-20 bg-black/25 md:hidden" onClick={() => setDrawerOpen(false)} />}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-10 flex h-14 min-w-0 shrink-0 flex-nowrap items-center gap-1 border-b bg-white px-2 py-0 sm:px-5 md:gap-4" style={{ borderColor: BRAND.border }}>
          <button type="button" className="grid h-8 w-7 shrink-0 place-items-center rounded-md text-[#374151] hover:bg-slate-50 md:hidden" onClick={() => setDrawerOpen(true)} aria-label="Abrir menu">
            <FiMenu style={{ fontSize: 22 }} />
          </button>
          <div className="flex min-w-0 flex-1 items-center gap-1 md:gap-3">
            {/* Titulo a la misma altura y centrado vertical que la campanita y
                las demas acciones del header (h-8 = 32px). */}
            <h1 className="flex h-8 min-w-0 items-center text-sm font-semibold text-[#171717] md:text-base" title={headerTitleMobile}>
              <span className="block min-w-0 truncate">{headerTitleMobile}</span>
            </h1>
            {headerTitleLogo && (
              <img
                src={headerTitleLogo}
                alt={headerTitle}
                className="h-9 w-auto max-w-[136px] shrink-0 object-contain md:h-8 md:max-w-52"
              />
            )}
          </div>
          {isProjectContext && activeProjectId && (
            <button
              type="button"
              onClick={() => setProjectDocumentsOpen(true)}
              className="hidden h-8 items-center gap-2 rounded-md border bg-white px-3 text-xs font-semibold text-[#1877F2] transition-colors hover:bg-softblue md:inline-flex"
              style={{ borderColor: BRAND.border }}
            >
              <FiFileText /> Documentos del proyecto
            </button>
          )}
          {canManage && (
            <span className="hidden items-center gap-1.5 rounded-md bg-softblue px-3 md:inline-flex" style={{ height: 28, fontSize: 12, color: BRAND.blue }}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: BRAND.blue }} /> Acceso de gerencia
            </span>
          )}
          {showHeaderCurrency && (
            <CurrencyToggle
              className="ml-auto shrink-0 !flex-nowrap !gap-0 [&_button]:!h-6 [&_button]:!px-1.5 [&_button]:!text-[10px] md:ml-0 md:[&_button]:!h-7 md:[&_button]:!px-3 md:[&_button]:!text-xs"
              currency={currency}
              setCurrency={setCurrency}
            />
          )}
<div className="flex shrink-0 items-center gap-0.5 md:gap-4">
          {activeProjectId && <button
            type="button"
            onClick={toggleSessionLock}
            disabled={lockBusy || sessionLocked === null}
            aria-pressed={sessionLocked === true}
            aria-label={sessionLocked ? 'Desactivar candado del proyecto' : 'Activar candado del proyecto'}
            title={sessionLocked === null ? 'Consultando estado del candado' : sessionLocked ? 'Proyecto en solo lectura: desactivar candado' : 'Activar candado: bloquear cambios en este proyecto'}
            className={`grid h-8 w-7 shrink-0 place-items-center rounded-md border-0 !bg-transparent transition-colors hover:bg-slate-50 disabled:opacity-50 [&_svg]:h-[17px] [&_svg]:w-[17px] md:h-8 md:w-8 md:border md:!bg-[var(--lock-background)] ${sessionLocked ? '!text-[#1877F2] md:!text-white' : '!text-[#6B7280]'}`}
            style={{ '--lock-background': sessionLocked ? BRAND.blue : '#FFFFFF', borderColor: sessionLocked ? BRAND.blue : BRAND.border } as React.CSSProperties}
          >
            {sessionLocked ? <FiLock size={17} /> : <FiUnlock size={17} />}
          </button>}
          <div className="relative">
            {canManage && (
              <>
                <button className="relative grid h-8 w-7 place-items-center rounded-md text-[#6B7280] hover:bg-slate-50 hover:text-[#171717] md:h-auto md:w-auto md:p-1" aria-label="Historial de proyectos" title="Historial de proyectos" onClick={() => { setBellOpen(false); setHistoryOpen((value) => !value); if (!historyOpen) loadDeletedProjects(); }}>
                  <FiClock style={{ fontSize: 17 }} />
                </button>
                {historyOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setHistoryOpen(false)} />
                <div className="fixed inset-x-3 top-16 z-50 max-h-[70vh] overflow-auto rounded-lg border bg-white shadow-2xl md:absolute md:inset-x-auto md:right-0 md:top-11 md:w-[min(24rem,calc(100vw-2rem))]" style={{ borderColor: BRAND.border }}>
                  <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: BRAND.border }}>
                    <span className="text-sm font-semibold">Historial de proyectos</span>
                    <span className="flex items-center gap-2">
                      <span className="badge bg-softblue" style={{ color: BRAND.blue }}>{deletedProjects.length}</span>
                      <button
                        type="button"
                        onClick={loadDeletedProjects}
                        disabled={historyLoading}
                        className="grid h-7 w-7 place-items-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
                        aria-label="Actualizar historial"
                        title="Actualizar"
                      >
                        <FiRefreshCw className={historyLoading ? 'animate-spin' : ''} style={{ fontSize: 14 }} />
                      </button>
                    </span>
                  </div>
                  {historyLoading ? (
                    <p className="px-4 py-6 text-center text-sm text-slate-400">Cargando…</p>
                  ) : deletedProjects.length === 0 ? (
                    <p className="flex flex-col items-center gap-1.5 px-4 py-8 text-center text-sm text-slate-400">
                      <FiCheckCircle style={{ fontSize: 20 }} /> Sin proyectos eliminados
                    </p>
                  ) : (
                    <div className="divide-y">
                      {deletedProjects.slice(0, 30).map((p) => (
                        <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium">{p.name}</p>
                            <p className="truncate text-[11px]" style={{ color: BRAND.muted }}>
                              {p.location || 'Sin ubicacion'}
                              {p.deletedAt ? ` · ${new Date(p.deletedAt).toLocaleDateString('es-PE')}` : ''}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button className="btn-neutral !h-8 !px-2.5 text-xs whitespace-nowrap" onClick={() => restaurarProyecto(Number(p.id))}>
                              <FiRotateCcw /> Restaurar
                            </button>
                            <button
                              className="grid h-8 w-8 place-items-center rounded-md border border-[#FECDD3] bg-[#FFF5F5] text-[#B42318] transition-colors hover:bg-[#FEE4E2]"
                              onClick={() => setPurgeTarget(p)}
                              title="Eliminar definitivamente"
                              aria-label={`Eliminar definitivamente ${p.name}`}
                            >
                              <FiTrash2 style={{ fontSize: 14 }} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
              </>
            )}
          </div>
          <div className="shrink-0">
            <NotificationMenu />
          </div>
          </div>
        </header>
        <main ref={projectContentRef} className={`flex-1 overflow-y-auto bg-canvas ${isProjectContext ? 'project-content' : ''} ${title === 'Modelo financiero' ? 'p-2 sm:p-3 md:p-4' : 'p-4 sm:p-5 md:p-6'}`}>
          {activeProjectId && lockError && <div role="alert" className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{lockError}</div>}
          <ProjectEditAccessContext.Provider value={{ enableEditing: enableProjectEditing, busy: lockBusy }}>
            <ProjectReadonlyContext.Provider value={!!activeProjectId && sessionLocked !== false}>{children}</ProjectReadonlyContext.Provider>
          </ProjectEditAccessContext.Provider>
        </main>
      </div>
      {projectDocumentsOpen && activeProjectId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/50" onClick={() => setProjectDocumentsOpen(false)} />
          <div className="relative max-h-[92vh] w-full max-w-5xl overflow-y-auto rounded-md border bg-white p-5 shadow-2xl" style={{ borderColor: BRAND.border }}>
            <div className="mb-4 flex items-center justify-between gap-3 border-b pb-3" style={{ borderColor: BRAND.border }}>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold" style={{ color: BRAND.ink }}>{activeProject?.name || 'Proyecto'}</p>
                <p className="text-xs" style={{ color: BRAND.muted }}>Archivos comerciales, cotizaciones y financiamiento.</p>
              </div>
              <button className="btn-neutral !h-8 text-sm" onClick={() => setProjectDocumentsOpen(false)}>Cerrar</button>
            </div>
            <ProjectDocuments projectId={activeProjectId} />
          </div>
        </div>
      )}
      {purgeTarget && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center p-4 sm:items-center">
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={() => !purging && setPurgeTarget(null)} />
          <div className="relative w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-[0_24px_64px_rgba(15,23,42,0.28)]">
            <div className="h-1.5 w-full" style={{ background: 'linear-gradient(90deg,#7F1D1D,#B42318)' }} />
            <div className="px-6 pb-6 pt-7">
              <div className="flex items-start gap-4">
                <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[#FEF3F2] text-xl text-[#B42318] ring-1 ring-[#FEE4E2]">
                  <FiTrash2 />
                </span>
                <div className="min-w-0 flex-1">
                  <h3 className="text-[17px] font-semibold leading-snug text-slate-900">Eliminar definitivamente</h3>
                  <p className="mt-1 text-sm leading-relaxed text-slate-500">
                    Vas a borrar <span className="font-semibold text-slate-700">{purgeTarget.name}</span> de forma permanente. No se puede deshacer.
                  </p>
                </div>
              </div>
              <div className="mt-4 flex items-start gap-2.5 rounded-xl bg-[#FEF3F2] px-3.5 py-3 ring-1 ring-[#FEE4E2]">
                <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[#B42318] text-[11px] font-bold text-white">!</span>
                <p className="text-xs leading-relaxed text-[#B42318]">
                  Se borrarán también sus planos, calles, lotes, ventas y pagos. Esta acción no se puede revertir.
                </p>
              </div>
            </div>
            <div className="flex flex-col-reverse gap-2 border-t border-slate-100 bg-slate-50/70 px-6 py-4 sm:flex-row sm:justify-end">
              <button type="button" className="btn-neutral !h-10 !rounded-xl" onClick={() => setPurgeTarget(null)} disabled={purging}>
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => eliminarDefinitivo(Number(purgeTarget.id))}
                disabled={purging}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-[#B42318] px-4 text-sm font-semibold text-white shadow-[0_8px_18px_rgba(180,35,24,0.24)] transition-all hover:bg-[#9A1E14] disabled:opacity-60"
              >
                {purging ? (
                  <>
                    <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                    Eliminando…
                  </>
                ) : (
                  <>
                    <FiTrash2 /> Eliminar definitivamente
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
