import { useState, useEffect, useRef } from 'react';
import {
  Shield,
  Monitor,
  Clock,
  Lock,
  Unlock,
  PlusCircle,
  Gamepad2,
  Globe,
  MessageSquare,
  Film,
  BookOpen,
  Settings,
  Activity,
  Youtube,
  Send,
  XOctagon,
  Sliders,
  CheckCircle2,
  Trash2,
  BarChart3,
  Calendar,
  History,
  TrendingUp,
  Search,
  ChevronLeft,
  ChevronRight,
  Key,
  Eye,
  EyeOff,
  AlertCircle,
  X,
  Users,
  Link2,
  Unlink,
  Pencil,
  Laptop
} from 'lucide-react';

type Platform = 'windows' | 'macos';

interface AppRule {
  // App identifier: executable name on Windows, bundle identifier on macOS.
  executableName: string;
  displayName: string;
  category: string;
  dailyLimitSeconds?: number;
  isBlockedAlways?: boolean;
}

interface CategoryLimit {
  category: string;
  dailyLimitSeconds: number;
  weekendOnly?: boolean;
}

interface BedtimeWindow {
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
}

interface BedtimeSchedule extends BedtimeWindow {
  enabled: boolean;
  // 7 entries, 0 = Sunday; null = default window. Each entry is the curfew that starts on that day.
  byWeekday?: (BedtimeWindow | null)[] | null;
}

interface Child {
  id: string;
  name: string;
  timeZone: string;
  dailyGlobalLimitSeconds: number;
  dailyLimitsByWeekday?: (number | null)[] | null;
  warningThresholdSeconds: number;
  emergencyLock: boolean;
  bonusSecondsToday: number;
  bonusDate?: string;
  bedtime: BedtimeSchedule;
  categoryLimits: CategoryLimit[];
  appRules: AppRule[];
}

interface ActiveSession {
  deviceId: string;
  currentApp: string;
  appDisplayName?: string;
  windowTitle: string;
  category: string;
  isIdle: boolean;
  idleSeconds: number;
  lastHeartbeat: string;
  connected: boolean;
}

interface DailyUsageSummary {
  date: string;
  deviceId: string;
  totalActiveSeconds: number;
  categorySeconds: Record<string, number>;
  appSeconds: Record<string, number>;
}

interface ChildDailyUsageSummary {
  date: string;
  childId: string;
  totalActiveSeconds: number;
  categorySeconds: Record<string, number>;
  appSeconds: Record<string, number>;
}

interface DeviceSummary {
  deviceId: string;
  childId: string | null;
  manualLock: boolean;
  platform: Platform;
  appDisplayNames?: Record<string, string>;
  session?: ActiveSession;
  usageToday: DailyUsageSummary;
}

interface ChildSummary {
  child: Child;
  usageToday: ChildDailyUsageSummary;
  devices: DeviceSummary[];
}

interface TelemetryEvent {
  id: string;
  deviceId: string;
  timestamp: string;
  type: 'YOUTUBE' | 'IM_MESSAGE';
  app: string;
  titleOrText: string;
  details?: Record<string, any>;
}

interface AppActivityLog {
  id: string;
  deviceId: string;
  app: string;
  windowTitle: string;
  category: string;
  timestamp: string;
  endTime?: string;
  date: string;
  hour: number;
  durationSeconds: number;
}

interface HourlyUsageSummary {
  hour: number;
  totalSeconds: number;
  categorySeconds: Record<string, number>;
  appSeconds: Record<string, number>;
}

const COMMON_TIME_ZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland'
];

const UNLINKED_VIEW = '__unlinked__';
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ALL_CATEGORIES = ['Games', 'Browsers', 'Social', 'Media', 'Education', 'Productivity', 'System', 'Other'];

function getWeekdayInTimeZone(timeZone: string): number {
  try {
    const fixedMatch = /^(?:UTC|GMT)?([+-])(\d{2}):?(\d{2})$/i.exec(timeZone.trim());
    if (fixedMatch) {
      const sign = fixedMatch[1] === '+' ? 1 : -1;
      const offsetMin = sign * (parseInt(fixedMatch[2], 10) * 60 + parseInt(fixedMatch[3], 10));
      return new Date(Date.now() + offsetMin * 60000).getUTCDay();
    }
    const short = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date());
    const idx = WEEKDAYS.indexOf(short);
    return idx >= 0 ? idx : new Date().getDay();
  } catch {
    return new Date().getDay();
  }
}

export default function App() {
  const [children, setChildren] = useState<ChildSummary[]>([]);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [selectedView, setSelectedView] = useState<string>(''); // childId or UNLINKED_VIEW
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [telemetry, setTelemetry] = useState<TelemetryEvent[]>([]);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<'monitor' | 'analytics' | 'limits' | 'apps'>('monitor');
  const [notification, setNotification] = useState<string | null>(null);

  // Authentication state
  const [token, setToken] = useState<string | null>(() => localStorage.getItem('watchtower_token'));
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [loginPassword, setLoginPassword] = useState<string>('');
  const [showLoginPassword, setShowLoginPassword] = useState<boolean>(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isLoggingIn, setIsLoggingIn] = useState<boolean>(false);
  const [cooldownSeconds, setCooldownSeconds] = useState<number>(() => {
    const savedLockout = sessionStorage.getItem('watchtower_lockout_until');
    if (savedLockout) {
      const remaining = Math.ceil((parseInt(savedLockout, 10) - Date.now()) / 1000);
      return remaining > 0 ? remaining : 0;
    }
    return 0;
  });

  // Change password modal state
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState<boolean>(false);
  const [currPassword, setCurrPassword] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [changePasswordError, setChangePasswordError] = useState<string | null>(null);
  const [isChangingPassword, setIsChangingPassword] = useState<boolean>(false);

  // Child create / edit modal state
  const [isChildModalOpen, setIsChildModalOpen] = useState<boolean>(false);
  const [editingChildId, setEditingChildId] = useState<string | null>(null);
  const [childFormName, setChildFormName] = useState<string>('');
  const [childFormTimeZone, setChildFormTimeZone] = useState<string>('');
  const [childFormError, setChildFormError] = useState<string | null>(null);
  const [isSavingChild, setIsSavingChild] = useState<boolean>(false);

  // Analytics & Timeline state
  const todayStr = new Date().toISOString().split('T')[0];
  const [selectedDate, setSelectedDate] = useState<string>(todayStr);
  const [hourlyData, setHourlyData] = useState<HourlyUsageSummary[]>([]);
  const [timelineData, setTimelineData] = useState<AppActivityLog[]>([]);
  const [dailyHistory, setDailyHistory] = useState<Array<{ date: string; totalActiveSeconds: number }>>([]);
  const [timelineSearch, setTimelineSearch] = useState<string>('');
  const [categoryFilter, setCategoryFilter] = useState<string>('All');
  const [savingCategoryApp, setSavingCategoryApp] = useState<string | null>(null);
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [telemetrySearch, setTelemetrySearch] = useState<string>('');
  const [telemetryTypeFilter, setTelemetryTypeFilter] = useState<'ALL' | 'YOUTUBE' | 'IM_MESSAGE'>('ALL');

  // New app rule form state
  const [newAppExe, setNewAppExe] = useState('');
  const [newAppDisplayName, setNewAppDisplayName] = useState('');
  const [newAppCategory, setNewAppCategory] = useState('Games');
  const [newAppLimitMinutes, setNewAppLimitMinutes] = useState<number | ''>('');

  const wsRef = useRef<WebSocket | null>(null);

  const showNotification = (msg: string) => {
    setNotification(msg);
    setTimeout(() => setNotification(null), 4000);
  };

  const authFetch = async (url: string, options: RequestInit = {}) => {
    const currentToken = token || localStorage.getItem('watchtower_token') || '';
    const headers: Record<string, string> = {
      ...((options.headers as Record<string, string>) || {}),
      Authorization: `Bearer ${currentToken}`
    };
    if (options.body && typeof options.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      localStorage.removeItem('watchtower_token');
      setToken(null);
      setIsAuthenticated(false);
      throw new Error('Unauthorized. Please unlock the dashboard.');
    }
    return res;
  };

  const refreshState = async () => {
    try {
      const [cRes, dRes] = await Promise.all([authFetch('/api/children'), authFetch('/api/devices')]);
      if (cRes.ok) {
        const cData = await cRes.json();
        const cList: ChildSummary[] = cData.children || [];
        setChildren(cList);
        setSelectedView((curr) => {
          if (curr === UNLINKED_VIEW) return curr;
          if (curr && cList.some((c) => c.child.id === curr)) return curr;
          return cList.length > 0 ? cList[0].child.id : UNLINKED_VIEW;
        });
      }
      if (dRes.ok) {
        const dData = await dRes.json();
        setDevices(dData.devices || []);
      }
    } catch {
      // ignore transient errors
    }
  };

  // Verify auth on mount
  useEffect(() => {
    const checkAuth = async () => {
      const savedToken = localStorage.getItem('watchtower_token');
      if (!savedToken) {
        setIsAuthenticated(false);
        return;
      }
      try {
        const res = await fetch('/api/auth/status', {
          headers: { Authorization: `Bearer ${savedToken}` }
        });
        const data = await res.json();
        if (data.authenticated) {
          setToken(savedToken);
          setIsAuthenticated(true);
        } else {
          localStorage.removeItem('watchtower_token');
          setToken(null);
          setIsAuthenticated(false);
        }
      } catch {
        setToken(savedToken);
        setIsAuthenticated(true);
      }
    };
    checkAuth();
  }, []);

  // Cooldown countdown timer ticker
  useEffect(() => {
    if (cooldownSeconds <= 0) {
      sessionStorage.removeItem('watchtower_lockout_until');
      return;
    }
    const timer = setInterval(() => {
      setCooldownSeconds((prev) => {
        if (prev <= 1) {
          sessionStorage.removeItem('watchtower_lockout_until');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownSeconds]);

  const startCooldown = (seconds: number = 5) => {
    const lockoutUntil = Date.now() + seconds * 1000;
    sessionStorage.setItem('watchtower_lockout_until', lockoutUntil.toString());
    setCooldownSeconds(seconds);
  };

  const handleLogin = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (cooldownSeconds > 0) return;
    setLoginError(null);
    setIsLoggingIn(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: loginPassword })
      });
      const data = await res.json();
      if (res.ok && data.success && data.token) {
        localStorage.setItem('watchtower_token', data.token);
        sessionStorage.removeItem('watchtower_lockout_until');
        setCooldownSeconds(0);
        setToken(data.token);
        setIsAuthenticated(true);
        setLoginPassword('');
        showNotification('🛡️ Dashboard unlocked');
      } else {
        const retry = Number(data.retryAfter) || (res.status === 429 || res.status === 401 ? 5 : 0);
        if (retry > 0) startCooldown(retry);
        setLoginError(data.error || 'Incorrect password. Please wait 5s before retrying.');
      }
    } catch {
      setLoginError('Failed to connect to server');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLockDashboard = () => {
    localStorage.removeItem('watchtower_token');
    setToken(null);
    setIsAuthenticated(false);
    if (wsRef.current) wsRef.current.close();
    showNotification('🔒 Dashboard locked');
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setChangePasswordError(null);
    if (newPassword !== confirmPassword) {
      setChangePasswordError('New passwords do not match');
      return;
    }
    if (newPassword.length < 8) {
      setChangePasswordError('New password must be at least 8 characters');
      return;
    }
    setIsChangingPassword(true);
    try {
      const res = await authFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: currPassword, newPassword })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        if (data.token) {
          localStorage.setItem('watchtower_token', data.token);
          setToken(data.token);
        }
        setIsChangePasswordOpen(false);
        setCurrPassword('');
        setNewPassword('');
        setConfirmPassword('');
        showNotification('✅ Dashboard password successfully changed!');
      } else {
        setChangePasswordError(data.error || 'Failed to change password');
      }
    } catch (err: any) {
      setChangePasswordError(err.message || 'Error communicating with server');
    } finally {
      setIsChangingPassword(false);
    }
  };

  const upsertDeviceInList = (list: DeviceSummary[], dev: DeviceSummary): DeviceSummary[] => {
    const idx = list.findIndex((d) => d.deviceId === dev.deviceId);
    if (idx >= 0) {
      const copy = [...list];
      copy[idx] = dev;
      return copy;
    }
    return [...list, dev];
  };

  const connectWebSocket = async () => {
    const currentToken = token || localStorage.getItem('watchtower_token');
    if (!currentToken) return;

    let ticket = '';
    try {
      const res = await fetch('/api/auth/ws-ticket', {
        method: 'POST',
        headers: { Authorization: `Bearer ${currentToken}` }
      });
      if (!res.ok) return;
      const data = await res.json();
      ticket = data.ticket;
    } catch {
      return;
    }
    if (!ticket) return;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.host;
    const wsUrl = `${protocol}//${host}/ws/dashboard?ticket=${encodeURIComponent(ticket)}`;

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setWsConnected(true);
    };

    ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.type === 'INIT_STATE') {
          const cList: ChildSummary[] = data.children || [];
          const dList: DeviceSummary[] = data.devices || [];
          setChildren(cList);
          setDevices(dList);
          setSelectedView((curr) => {
            if (curr === UNLINKED_VIEW) return curr;
            if (curr && cList.some((c) => c.child.id === curr)) return curr;
            return cList.length > 0 ? cList[0].child.id : UNLINKED_VIEW;
          });
          if (data.recentTelemetry) setTelemetry(data.recentTelemetry);
        } else if (data.type === 'CHILD_CREATED' && data.summary) {
          setChildren((prev) => {
            const exists = prev.some((c) => c.child.id === data.summary.child.id);
            return exists
              ? prev.map((c) => (c.child.id === data.summary.child.id ? data.summary : c))
              : [...prev, data.summary];
          });
        } else if (data.type === 'CHILD_UPDATED' && data.summary) {
          setChildren((prev) =>
            prev.map((c) => (c.child.id === data.summary.child.id ? data.summary : c))
          );
        } else if (data.type === 'CHILD_DELETED') {
          setChildren((prev) => prev.filter((c) => c.child.id !== data.childId));
          setSelectedView((curr) => (curr === data.childId ? UNLINKED_VIEW : curr));
        } else if (data.type === 'DEVICE_CONNECTED' && data.device) {
          setDevices((prev) => upsertDeviceInList(prev, data.device));
        } else if (data.type === 'DEVICE_UPDATED') {
          if (data.device) {
            setDevices((prev) => upsertDeviceInList(prev, data.device));
          }
          if (Array.isArray(data.children)) {
            setChildren(data.children);
          }
        } else if (data.type === 'DEVICE_ACTIVITY_UPDATE') {
          if (data.device) {
            setDevices((prev) => upsertDeviceInList(prev, data.device));
          }
          if (data.childId && data.childUsageToday) {
            setChildren((prev) =>
              prev.map((c) =>
                c.child.id === data.childId
                  ? {
                      ...c,
                      usageToday: data.childUsageToday,
                      devices: data.device ? upsertDeviceInList(c.devices, data.device) : c.devices
                    }
                  : c
              )
            );
          }
        } else if (data.type === 'DEVICE_DISCONNECTED') {
          setDevices((prev) =>
            prev.map((d) =>
              d.deviceId === data.deviceId
                ? { ...d, session: d.session ? { ...d.session, connected: false } : undefined }
                : d
            )
          );
          setChildren((prev) =>
            prev.map((c) => ({
              ...c,
              devices: c.devices.map((d) =>
                d.deviceId === data.deviceId
                  ? { ...d, session: d.session ? { ...d.session, connected: false } : undefined }
                  : d
              )
            }))
          );
        } else if (data.type === 'DEVICE_REMOVED') {
          setDevices((prev) => prev.filter((d) => d.deviceId !== data.deviceId));
          setChildren((prev) =>
            prev.map((c) => ({
              ...c,
              devices: c.devices.filter((d) => d.deviceId !== data.deviceId)
            }))
          );
          setSelectedDeviceId((curr) => (curr === data.deviceId ? '' : curr));
        } else if (data.type === 'TELEMETRY_EVENT') {
          setTelemetry((prev) => [data.event, ...prev.slice(0, 99)]);
        }
      } catch (err) {
        console.error('Error parsing WS message:', err);
      }
    };

    ws.onclose = () => {
      setWsConnected(false);
      if (localStorage.getItem('watchtower_token')) {
        setTimeout(connectWebSocket, 3000);
      }
    };
  };

  useEffect(() => {
    if (!isAuthenticated) return;
    refreshState();
    connectWebSocket();
    return () => {
      wsRef.current?.close();
    };
  }, [isAuthenticated, token]);

  const unlinkedDevices = devices.filter((d) => !d.childId);
  const selectedChildSummary =
    selectedView !== UNLINKED_VIEW
      ? children.find((c) => c.child.id === selectedView) || null
      : null;

  // Devices belonging to the active view (either the selected child's devices or unlinked devices)
  const viewDevices: DeviceSummary[] = selectedChildSummary
    ? devices.filter((d) => d.childId === selectedChildSummary.child.id)
    : unlinkedDevices;

  // Keep selectedDeviceId valid for analytics inspection
  useEffect(() => {
    if (viewDevices.length === 0) {
      setSelectedDeviceId('');
    } else if (!viewDevices.some((d) => d.deviceId === selectedDeviceId)) {
      setSelectedDeviceId(viewDevices[0].deviceId);
    }
  }, [selectedView, devices.length]);

  const fetchAnalyticsData = (
    deviceId: string,
    childId: string | null,
    date: string,
    hour?: number | null
  ) => {
    if (!isAuthenticated) return;

    if (childId) {
      authFetch(`/api/children/${encodeURIComponent(childId)}/history?days=14`)
        .then((r) => r.json())
        .then((d) => {
          if (d.history) setDailyHistory(d.history);
        })
        .catch(() => {});
    } else if (deviceId) {
      authFetch(`/api/devices/${encodeURIComponent(deviceId)}/history?days=14`)
        .then((r) => r.json())
        .then((d) => {
          if (d.history) setDailyHistory(d.history);
        })
        .catch(() => {});
    } else {
      setDailyHistory([]);
    }

    if (!deviceId) {
      setHourlyData([]);
      setTimelineData([]);
      return;
    }

    authFetch(`/api/devices/${encodeURIComponent(deviceId)}/hourly?date=${date}`)
      .then((r) => r.json())
      .then((d) => {
        if (d.hourly) setHourlyData(d.hourly);
      })
      .catch(() => {});

    const hourParam = hour !== null && hour !== undefined ? `&hour=${hour}` : '';
    authFetch(`/api/devices/${encodeURIComponent(deviceId)}/timeline?date=${date}&limit=1000${hourParam}`)
      .then((r) => r.json())
      .then((d) => {
        if (d.timeline) setTimelineData(d.timeline);
      })
      .catch(() => {});

    authFetch(`/api/devices/${encodeURIComponent(deviceId)}/telemetry?date=${date}&limit=1000`)
      .then((r) => r.json())
      .then((d) => {
        if (d.telemetry) setTelemetry(d.telemetry);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (activeTab === 'analytics') {
      fetchAnalyticsData(
        selectedDeviceId,
        selectedChildSummary ? selectedChildSummary.child.id : null,
        selectedDate,
        selectedHour
      );
    }
  }, [selectedDeviceId, selectedChildSummary?.child.id, selectedDate, selectedHour, activeTab, isAuthenticated]);

  const formatSeconds = (sec: number) => {
    if (sec >= 86400) return '24h (Unlimited)';
    const hours = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (hours > 0) return `${hours}h ${mins}m`;
    if (mins > 0) return `${mins}m ${s}s`;
    return `${s}s`;
  };

  const formatSecondsShort = (sec: number) => {
    const m = Math.round(sec / 60);
    if (m >= 60) return `${(sec / 3600).toFixed(1)}h`;
    return `${m}m`;
  };

  const appLabelForDevice = (dev: DeviceSummary | undefined, app: string): string => {
    const norm = app.trim().toLowerCase();
    if (dev?.session?.appDisplayName && dev.session.currentApp.trim().toLowerCase() === norm) {
      return dev.session.appDisplayName;
    }
    return dev?.appDisplayNames?.[norm] || app;
  };

  // ---- Child actions ----

  const openCreateChildModal = () => {
    setEditingChildId(null);
    setChildFormName('');
    let defaultTz = '';
    try {
      defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      defaultTz = '';
    }
    setChildFormTimeZone(defaultTz);
    setChildFormError(null);
    setIsChildModalOpen(true);
  };

  const openEditChildModal = (child: Child) => {
    setEditingChildId(child.id);
    setChildFormName(child.name);
    setChildFormTimeZone(child.timeZone);
    setChildFormError(null);
    setIsChildModalOpen(true);
  };

  const handleSaveChildModal = async (e: React.FormEvent) => {
    e.preventDefault();
    setChildFormError(null);
    const name = childFormName.trim();
    if (!name) {
      setChildFormError('Child name is required.');
      return;
    }
    setIsSavingChild(true);
    try {
      const tz = childFormTimeZone.trim();
      if (editingChildId) {
        const res = await authFetch(`/api/children/${encodeURIComponent(editingChildId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ name, ...(tz ? { timeZone: tz } : {}) })
        });
        const data = await res.json();
        if (!res.ok) {
          setChildFormError(data.error || 'Failed to update child');
          return;
        }
        showNotification(`Updated ${data.child.name}`);
      } else {
        const res = await authFetch('/api/children', {
          method: 'POST',
          body: JSON.stringify({ name, ...(tz ? { timeZone: tz } : {}) })
        });
        const data = await res.json();
        if (!res.ok) {
          setChildFormError(data.error || 'Failed to create child');
          return;
        }
        setSelectedView(data.child.id);
        setActiveTab('monitor');
        showNotification(`Created child "${data.child.name}"`);
      }
      setIsChildModalOpen(false);
      await refreshState();
    } catch (err: any) {
      setChildFormError(err.message || 'Request failed');
    } finally {
      setIsSavingChild(false);
    }
  };

  const handleDeleteChild = async (child: Child) => {
    if (!window.confirm(`Delete child "${child.name}"? This cannot be undone.`)) return;
    try {
      const res = await authFetch(`/api/children/${encodeURIComponent(child.id)}`, { method: 'DELETE' });
      const data = await res.json();
      if (!res.ok) {
        showNotification(`⚠️ ${data.error || 'Could not delete child'}`);
        return;
      }
      showNotification(`Deleted child "${child.name}"`);
      await refreshState();
    } catch (e) {
      console.error(e);
    }
  };

  const handleSaveChildPolicy = async (childId: string, updatedFields: Partial<Child>) => {
    try {
      const res = await authFetch(`/api/children/${encodeURIComponent(childId)}/policy`, {
        method: 'POST',
        body: JSON.stringify(updatedFields)
      });
      if (res.ok) {
        showNotification('Policy updated & pushed to linked devices');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleChildGrantTime = async (child: Child, minutes: number) => {
    try {
      const res = await authFetch(`/api/children/${encodeURIComponent(child.id)}/grant-time`, {
        method: 'POST',
        body: JSON.stringify({ extraMinutes: minutes })
      });
      if (res.ok) {
        showNotification(
          minutes > 0
            ? `Added +${minutes} minutes for ${child.name}`
            : `Removed ${Math.abs(minutes)} minutes for ${child.name}`
        );
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleChildClearBonus = async (child: Child) => {
    const current = child.bonusSecondsToday || 0;
    if (current <= 0) {
      showNotification('No bonus time to remove');
      return;
    }
    await handleChildGrantTime(child, -Math.ceil(current / 60));
  };

  const handleToggleChildEmergencyLock = async (child: Child) => {
    const nextLocked = !child.emergencyLock;
    try {
      const res = await authFetch(`/api/children/${encodeURIComponent(child.id)}/emergency-lock`, {
        method: 'POST',
        body: JSON.stringify({ locked: nextLocked })
      });
      if (res.ok) {
        showNotification(
          nextLocked
            ? `🚨 Locked all devices for ${child.name}`
            : `🔓 Unlocked devices for ${child.name}`
        );
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleChangeChildAppCategory = async (childId: string, app: string, category: string) => {
    setSavingCategoryApp(app);
    try {
      const res = await authFetch(`/api/children/${encodeURIComponent(childId)}/app-category`, {
        method: 'POST',
        body: JSON.stringify({ app, category })
      });
      if (res.ok) {
        showNotification(`Set ${app} → ${category}`);
        setTimelineData((prev) =>
          prev.map((r) => (r.app.toLowerCase() === app.toLowerCase() ? { ...r, category } : r))
        );
        fetchAnalyticsData(selectedDeviceId, childId, selectedDate, selectedHour);
      } else {
        showNotification('Failed to update category');
      }
    } catch (e) {
      console.error(e);
      showNotification('Failed to update category');
    } finally {
      setSavingCategoryApp(null);
    }
  };

  // ---- Device actions ----

  const handleLinkDevice = async (deviceId: string, targetChildId: string | null) => {
    try {
      const res = await authFetch(`/api/devices/${encodeURIComponent(deviceId)}/child`, {
        method: 'PUT',
        body: JSON.stringify({ childId: targetChildId })
      });
      if (res.ok) {
        const targetName = targetChildId
          ? children.find((c) => c.child.id === targetChildId)?.child.name || 'child'
          : null;
        showNotification(
          targetName ? `Linked ${deviceId} to ${targetName}` : `Unlinked ${deviceId}`
        );
        await refreshState();
      } else {
        const data = await res.json();
        showNotification(`⚠️ ${data.error || 'Failed to update device link'}`);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleToggleDeviceManualLock = async (dev: DeviceSummary) => {
    const nextLocked = !dev.manualLock;
    try {
      const res = await authFetch(`/api/devices/${encodeURIComponent(dev.deviceId)}/manual-lock`, {
        method: 'POST',
        body: JSON.stringify({ locked: nextLocked })
      });
      if (res.ok) {
        showNotification(
          nextLocked ? `🔒 Manually locked ${dev.deviceId}` : `🔓 Unlocked ${dev.deviceId}`
        );
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleKillActiveApp = async (dev: DeviceSummary) => {
    if (!dev.session?.currentApp) return;
    try {
      const res = await authFetch(`/api/devices/${encodeURIComponent(dev.deviceId)}/kill-app`, {
        method: 'POST',
        body: JSON.stringify({ executableName: dev.session.currentApp })
      });
      if (res.ok) {
        showNotification(`Sent command to close ${dev.session.currentApp} on ${dev.deviceId}`);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleRemoveDevice = async (deviceId: string) => {
    if (!window.confirm(`Remove device "${deviceId}" and all of its per-device data? This cannot be undone.`)) return;
    try {
      const res = await authFetch(`/api/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
      if (res.ok) {
        showNotification(`Removed device ${deviceId}`);
        await refreshState();
      }
    } catch (e) {
      console.error(e);
    }
  };

  // ---- Child policy helper controls ----

  const toggleWeekdaySchedule = (child: Child, on: boolean) => {
    handleSaveChildPolicy(child.id, {
      ...child,
      dailyLimitsByWeekday: on ? [null, null, null, null, null, null, null] : null
    });
  };

  const saveWeekdayLimit = (child: Child, index: number, rawHours: string) => {
    const existing =
      Array.isArray(child.dailyLimitsByWeekday) && child.dailyLimitsByWeekday.length === 7
        ? [...child.dailyLimitsByWeekday]
        : ([null, null, null, null, null, null, null] as (number | null)[]);
    const trimmed = rawHours.trim();
    existing[index] = trimmed === '' ? null : Math.max(0, Math.round(parseFloat(trimmed) * 3600));
    handleSaveChildPolicy(child.id, { ...child, dailyLimitsByWeekday: existing });
  };

  const toggleBedtimeByWeekday = (child: Child, on: boolean) => {
    handleSaveChildPolicy(child.id, {
      ...child,
      bedtime: {
        ...child.bedtime,
        byWeekday: on ? [null, null, null, null, null, null, null] : null
      }
    });
  };

  const saveBedtimeDay = (child: Child, index: number, patch: Partial<BedtimeWindow> | null) => {
    const bt = child.bedtime;
    const days: (BedtimeWindow | null)[] =
      Array.isArray(bt.byWeekday) && bt.byWeekday.length === 7
        ? [...bt.byWeekday]
        : [null, null, null, null, null, null, null];
    if (patch === null) {
      days[index] = null;
    } else {
      const base = days[index] || {
        startHour: bt.startHour,
        startMinute: bt.startMinute,
        endHour: bt.endHour,
        endMinute: bt.endMinute
      };
      days[index] = { ...base, ...patch };
    }
    handleSaveChildPolicy(child.id, { ...child, bedtime: { ...bt, byWeekday: days } });
  };

  const handleAddAppRule = (child: Child) => {
    if (!newAppExe.trim()) return;
    const typed = newAppExe.trim();
    const childHasMac = viewDevices.some((d) => d.platform === 'macos');
    // Only auto-append ".exe" when the child has no macOS devices and the typed
    // identifier has no dot (so macOS bundle identifiers are never altered).
    const cleanExe =
      childHasMac || typed.includes('.') || typed.toLowerCase().endsWith('.exe')
        ? typed
        : `${typed}.exe`;
    const newRule: AppRule = {
      executableName: cleanExe,
      displayName: newAppDisplayName.trim() || cleanExe,
      category: newAppCategory,
      dailyLimitSeconds: newAppLimitMinutes ? Number(newAppLimitMinutes) * 60 : undefined
    };

    const existingIdx = child.appRules.findIndex(
      (r) => r.executableName.toLowerCase() === cleanExe.toLowerCase()
    );
    const updatedRules = [...child.appRules];
    if (existingIdx >= 0) {
      updatedRules[existingIdx] = newRule;
    } else {
      updatedRules.push(newRule);
    }

    handleSaveChildPolicy(child.id, { ...child, appRules: updatedRules });
    setNewAppExe('');
    setNewAppDisplayName('');
    setNewAppLimitMinutes('');
  };

  const handleDeleteAppRule = (child: Child, exeName: string) => {
    const updatedRules = child.appRules.filter(
      (r) => r.executableName.toLowerCase() !== exeName.toLowerCase()
    );
    handleSaveChildPolicy(child.id, { ...child, appRules: updatedRules });
  };

  const getCategoryIcon = (category: string) => {
    switch (category) {
      case 'Games':
        return <Gamepad2 className="w-5 h-5 text-indigo-600" />;
      case 'Browsers':
        return <Globe className="w-5 h-5 text-blue-600" />;
      case 'Social':
        return <MessageSquare className="w-5 h-5 text-emerald-600" />;
      case 'Media':
        return <Film className="w-5 h-5 text-amber-600" />;
      case 'Education':
      case 'Productivity':
        return <BookOpen className="w-5 h-5 text-teal-600" />;
      default:
        return <Activity className="w-5 h-5 text-slate-500" />;
    }
  };

  const getCategoryBadgeClass = (category: string) => {
    switch (category) {
      case 'Games':
        return 'bg-purple-500/10 text-purple-600 border-purple-500/20';
      case 'Browsers':
        return 'bg-sky-500/10 text-sky-600 border-sky-500/20';
      case 'Social':
        return 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20';
      case 'Media':
        return 'bg-rose-500/10 text-rose-600 border-rose-500/20';
      case 'Education':
      case 'Productivity':
        return 'bg-teal-500/10 text-teal-600 border-teal-500/20';
      default:
        return 'bg-slate-100 text-slate-700 border-slate-300';
    }
  };

  // ---- Computed metrics for selected child ----
  const selectedChild = selectedChildSummary?.child ?? null;
  const childTotalUsed = selectedChildSummary?.usageToday?.totalActiveSeconds || 0;
  const childTodayBase = selectedChild
    ? (() => {
        const ws = selectedChild.dailyLimitsByWeekday;
        const day = getWeekdayInTimeZone(selectedChild.timeZone);
        return Array.isArray(ws) && typeof ws[day] === 'number'
          ? (ws[day] as number)
          : selectedChild.dailyGlobalLimitSeconds;
      })()
    : 86400;
  const childTotalLimit = selectedChild
    ? Math.max(0, childTodayBase + (selectedChild.bonusSecondsToday || 0))
    : 86400;
  const childPercentUsed = Math.min(100, Math.round((childTotalUsed / (childTotalLimit || 1)) * 100));

  // ---- Computed analytics metrics for selected device ----
  const inspectedDevice = devices.find((d) => d.deviceId === selectedDeviceId);
  const selectedDateTotalSeconds = hourlyData.reduce((acc, h) => acc + h.totalSeconds, 0);
  const peakHourEntry = [...hourlyData].sort((a, b) => b.totalSeconds - a.totalSeconds)[0];

  const appTotals: Record<string, number> = {};
  for (const h of hourlyData) {
    for (const [app, sec] of Object.entries(h.appSeconds || {})) {
      appTotals[app] = (appTotals[app] || 0) + sec;
    }
  }
  const topApp = Object.entries(appTotals).sort((a, b) => b[1] - a[1])[0];
  const maxHourlySeconds = Math.max(3600, ...hourlyData.map((h) => h.totalSeconds));

  const filteredTimeline = timelineData.filter((item) => {
    if (categoryFilter !== 'All' && item.category !== categoryFilter) return false;
    if (selectedHour !== null && item.hour !== selectedHour) return false;
    if (timelineSearch.trim()) {
      const q = timelineSearch.toLowerCase();
      return (
        item.app.toLowerCase().includes(q) ||
        (item.windowTitle && item.windowTitle.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const deviceTelemetry = telemetry.filter((t) => t.deviceId === selectedDeviceId);
  const filteredTelemetry = deviceTelemetry.filter((t) => {
    if (selectedDate) {
      const matchIso = t.timestamp.startsWith(selectedDate);
      let matchLocal = false;
      try {
        matchLocal = new Date(t.timestamp).toLocaleDateString('en-CA') === selectedDate;
      } catch {}
      if (!matchIso && !matchLocal) return false;
    }
    if (selectedHour !== null) {
      const eventHour = new Date(t.timestamp).getHours();
      if (eventHour !== selectedHour) return false;
    }
    if (telemetryTypeFilter !== 'ALL' && t.type !== telemetryTypeFilter) return false;
    if (telemetrySearch.trim()) {
      const q = telemetrySearch.toLowerCase();
      return (
        (t.titleOrText || '').toLowerCase().includes(q) ||
        (t.app || '').toLowerCase().includes(q)
      );
    }
    return true;
  });
  const youtubeTelemetry = filteredTelemetry.filter((t) => t.type === 'YOUTUBE');
  const imTelemetry = filteredTelemetry.filter((t) => t.type === 'IM_MESSAGE');

  const isUnlinkedView = selectedView === UNLINKED_VIEW || !selectedChildSummary;

  return (
    <div className="min-h-screen bg-slate-200 text-slate-900 flex flex-col font-sans selection:bg-blue-600 selection:text-white">
      {/* Toast Notification */}
      {notification && (
        <div className="fixed left-4 right-4 bottom-4 sm:left-auto sm:right-5 sm:top-5 sm:bottom-auto sm:max-w-sm z-[60] bg-white border border-blue-500/50 text-blue-700 px-4 py-3 rounded-xl shadow-2xl flex items-center gap-3 animate-fade-in">
          <CheckCircle2 className="w-5 h-5 text-blue-600 shrink-0" />
          <span className="text-sm font-medium">{notification}</span>
        </div>
      )}

      {/* Parent Password Lock Screen Gate */}
      {!isAuthenticated && (
        <div className="fixed inset-0 z-50 bg-slate-200/95 backdrop-blur-md flex flex-col items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-3xl p-6 sm:p-8 shadow-2xl flex flex-col items-center text-center relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-blue-500 via-indigo-500 to-purple-500" />
            <div className="p-4 bg-blue-600/10 border border-blue-500/20 rounded-2xl text-blue-600 mb-5 shadow-lg shadow-blue-500/5">
              <Shield className="w-10 h-10" />
            </div>
            <h2 className="text-2xl font-bold text-slate-900 tracking-tight mb-2">Watchtower Control Center</h2>
            <p className="text-sm text-slate-500 mb-6">Enter parent password to manage children, devices, and screen time</p>

            <form onSubmit={handleLogin} className="w-full space-y-4">
              <div className="relative">
                <input
                  type={showLoginPassword ? 'text' : 'password'}
                  value={loginPassword}
                  disabled={isLoggingIn || cooldownSeconds > 0}
                  onChange={(e) => {
                    setLoginPassword(e.target.value);
                    if (loginError) setLoginError(null);
                  }}
                  placeholder={cooldownSeconds > 0 ? `Locked for ${cooldownSeconds}s...` : 'Enter password...'}
                  autoFocus
                  className="w-full bg-slate-200/80 border border-slate-300 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 text-slate-900 text-center text-lg tracking-wider rounded-2xl px-4 py-3.5 outline-none transition-all pr-12 disabled:opacity-50 disabled:cursor-not-allowed"
                />
                <button
                  type="button"
                  disabled={isLoggingIn || cooldownSeconds > 0}
                  onClick={() => setShowLoginPassword(!showLoginPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-800 p-1 disabled:opacity-40"
                >
                  {showLoginPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>

              {loginError && (
                <div className="flex items-center gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-600 text-xs font-medium text-left">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{loginError}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={isLoggingIn || cooldownSeconds > 0}
                className={`w-full font-semibold py-3.5 px-4 rounded-2xl transition-all flex items-center justify-center gap-2 ${
                  cooldownSeconds > 0
                    ? 'bg-slate-100/80 border border-amber-500/30 text-amber-600 cursor-not-allowed shadow-inner'
                    : 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white shadow-lg shadow-blue-600/20 hover:shadow-blue-600/40 disabled:opacity-50'
                }`}
              >
                {isLoggingIn ? (
                  <span className="flex items-center gap-2">
                    <div className="w-4 h-4 border-2 border-slate-300/20 border-t-white rounded-full animate-spin" />
                    Unlocking...
                  </span>
                ) : cooldownSeconds > 0 ? (
                  <span className="flex items-center gap-2">
                    <Lock className="w-4 h-4 animate-pulse text-amber-600" />
                    Please wait {cooldownSeconds}s...
                  </span>
                ) : (
                  <>
                    <Unlock className="w-4 h-4" />
                    Unlock Dashboard
                  </>
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Change Password Modal */}
      {isChangePasswordOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-3xl p-6 shadow-2xl flex flex-col relative">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 mb-5">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-600">
                  <Key className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">Change Dashboard Password</h3>
                  <p className="text-xs text-slate-500">Protect access to controls and screen time logs</p>
                </div>
              </div>
              <button
                onClick={() => {
                  setIsChangePasswordOpen(false);
                  setChangePasswordError(null);
                }}
                className="text-slate-500 hover:text-slate-800 p-1.5 rounded-lg hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleChangePassword} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Current Password</label>
                <input
                  type="password"
                  value={currPassword}
                  onChange={(e) => setCurrPassword(e.target.value)}
                  placeholder="Enter current password"
                  required
                  className="w-full bg-slate-200 border border-slate-200 focus:border-blue-500 text-slate-900 text-sm rounded-xl px-3.5 py-2.5 outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">New Password</label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="At least 8 characters"
                  required
                  className="w-full bg-slate-200 border border-slate-200 focus:border-blue-500 text-slate-900 text-sm rounded-xl px-3.5 py-2.5 outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Confirm New Password</label>
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  required
                  className="w-full bg-slate-200 border border-slate-200 focus:border-blue-500 text-slate-900 text-sm rounded-xl px-3.5 py-2.5 outline-none"
                />
              </div>

              {changePasswordError && (
                <div className="flex items-center gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-600 text-xs font-medium">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{changePasswordError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => {
                    setIsChangePasswordOpen(false);
                    setChangePasswordError(null);
                  }}
                  className="px-4 py-2 text-xs font-medium text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-all"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isChangingPassword}
                  className="px-5 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-xl shadow-md shadow-blue-600/20 transition-all disabled:opacity-50"
                >
                  {isChangingPassword ? 'Saving...' : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create / Edit Child Modal */}
      {isChildModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-3xl p-6 shadow-2xl flex flex-col relative">
            <div className="flex items-center justify-between pb-4 border-b border-slate-200 mb-5">
              <div className="flex items-center gap-3">
                <div className="p-2 bg-blue-600/10 border border-blue-500/20 rounded-xl text-blue-600">
                  <Users className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    {editingChildId ? 'Edit Child' : 'Add Child'}
                  </h3>
                  <p className="text-xs text-slate-500">
                    A child owns one policy, time zone, and shared usage record across linked devices.
                  </p>
                </div>
              </div>
              <button
                onClick={() => setIsChildModalOpen(false)}
                className="text-slate-500 hover:text-slate-800 p-1.5 rounded-lg hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveChildModal} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Name</label>
                <input
                  type="text"
                  value={childFormName}
                  onChange={(e) => setChildFormName(e.target.value)}
                  placeholder="e.g. Leo"
                  maxLength={100}
                  required
                  autoFocus
                  className="w-full bg-slate-100 border border-slate-300 focus:border-blue-500 text-slate-900 text-sm rounded-xl px-3.5 py-2.5 outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5">Time Zone</label>
                <input
                  type="text"
                  list="watchtower-timezones"
                  value={childFormTimeZone}
                  onChange={(e) => setChildFormTimeZone(e.target.value)}
                  placeholder="Leave blank to use first linked device, or e.g. America/Los_Angeles"
                  className="w-full bg-slate-100 border border-slate-300 focus:border-blue-500 text-slate-900 text-sm rounded-xl px-3.5 py-2.5 outline-none"
                />
                <datalist id="watchtower-timezones">
                  {COMMON_TIME_ZONES.map((tz) => (
                    <option key={tz} value={tz} />
                  ))}
                </datalist>
                <p className="text-[11px] text-slate-500 mt-1">
                  Controls daily reset and bedtime. Accepts IANA names (e.g. America/New_York, Asia/Shanghai) or fixed offsets (e.g. UTC+08:00).
                </p>
              </div>

              {childFormError && (
                <div className="flex items-center gap-2 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-600 text-xs font-medium">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{childFormError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setIsChildModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingChild}
                  className="px-5 py-2 text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white rounded-xl shadow-md shadow-blue-600/20 disabled:opacity-50"
                >
                  {isSavingChild ? 'Saving...' : editingChildId ? 'Save Changes' : 'Create Child'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="border-b border-slate-200/80 bg-white/70 backdrop-blur sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 min-h-16 py-2 flex items-center justify-between flex-wrap gap-y-2">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-600/20 border border-blue-500/30 rounded-xl text-blue-600">
              <Shield className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-slate-900 flex items-center gap-2">
                WATCHTOWER
                <span className="hidden sm:inline-flex text-[10px] font-semibold tracking-wider uppercase px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 border border-blue-500/20">
                  Control Center
                </span>
              </h1>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 flex-wrap justify-end">
            <button
              onClick={openCreateChildModal}
              className="flex items-center gap-1.5 px-3 py-2 min-h-[40px] rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-all cursor-pointer"
            >
              <PlusCircle className="w-4 h-4" />
              <span>Add Child</span>
            </button>

            <div className="flex items-center gap-2 px-2.5 sm:px-3 py-2 rounded-full bg-slate-100/70 border border-slate-300/60 text-xs">
              <div className={`w-2 h-2 rounded-full ${wsConnected ? 'bg-emerald-400 animate-pulse' : 'bg-red-400'}`} />
              <span className="hidden sm:inline text-slate-700 font-medium">
                {wsConnected ? 'Live Sync' : 'Reconnecting...'}
              </span>
            </div>

            <button
              onClick={() => setIsChangePasswordOpen(true)}
              className="flex items-center gap-1.5 px-3 py-2.5 min-h-[40px] rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 transition-all cursor-pointer"
              title="Change Dashboard Password"
            >
              <Key className="w-4 h-4 text-amber-600" />
              <span className="hidden sm:inline">Password</span>
            </button>

            <button
              onClick={handleLockDashboard}
              className="flex items-center gap-1.5 px-3 py-2.5 min-h-[40px] rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 transition-all cursor-pointer"
              title="Lock Dashboard"
            >
              <Lock className="w-4 h-4 text-slate-500" />
              <span className="hidden sm:inline">Lock</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 flex-1 w-full flex flex-col gap-6">
        {/* Top Selector Strip: Children + Unlinked devices */}
        <section aria-label="Children and unlinked devices" className="flex flex-wrap items-stretch gap-3">
          {children.map((summary) => {
            const c = summary.child;
            const cDevices = devices.filter((d) => d.childId === c.id);
            const onlineCount = cDevices.filter((d) => d.session?.connected).length;
            const isSelected = selectedView === c.id;
            return (
              <button
                key={c.id}
                onClick={() => {
                  setSelectedView(c.id);
                }}
                className={`text-left px-4 py-3 rounded-2xl border transition-all flex flex-col gap-1 min-w-[180px] ${
                  isSelected
                    ? 'bg-white border-blue-500 ring-2 ring-blue-500/20 shadow-md'
                    : 'bg-white/60 border-slate-300/80 hover:bg-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-sm text-slate-900 truncate">{c.name}</span>
                  {c.emergencyLock && (
                    <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-red-600 text-white">
                      Locked
                    </span>
                  )}
                </div>
                <div className="text-xs text-slate-500 flex items-center justify-between gap-2">
                  <span>{formatSeconds(summary.usageToday?.totalActiveSeconds || 0)} today</span>
                  <span>
                    {cDevices.length} {cDevices.length === 1 ? 'device' : 'devices'}
                    {onlineCount > 0 ? ` · ${onlineCount} online` : ''}
                  </span>
                </div>
              </button>
            );
          })}

          {/* Unlinked devices section selector */}
          <button
            onClick={() => {
              setSelectedView(UNLINKED_VIEW);
              setActiveTab('monitor');
            }}
            className={`text-left px-4 py-3 rounded-2xl border transition-all flex flex-col gap-1 min-w-[180px] ${
              isUnlinkedView
                ? 'bg-white border-amber-500 ring-2 ring-amber-500/20 shadow-md'
                : unlinkedDevices.length > 0
                ? 'bg-amber-50/80 border-amber-300 hover:bg-amber-50'
                : 'bg-white/60 border-slate-300/80 hover:bg-white'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-bold text-sm text-slate-900 flex items-center gap-1.5">
                <Unlink className="w-4 h-4 text-amber-600" />
                Unlinked devices
              </span>
              {unlinkedDevices.length > 0 && (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-800">
                  {unlinkedDevices.length}
                </span>
              )}
            </div>
            <div className="text-xs text-slate-500">
              {unlinkedDevices.length === 0
                ? 'All devices linked'
                : 'Monitoring & manual lock only'}
            </div>
          </button>
        </section>

        {/* ========== VIEW A: UNLINKED DEVICES ========== */}
        {isUnlinkedView && (
          <div className="flex flex-col gap-6">
            <div className="bg-white/80 border border-amber-300/80 rounded-2xl p-6 shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <Unlink className="w-5 h-5 text-amber-600" /> Unlinked devices
                </h2>
                <p className="text-xs text-slate-600 mt-1">
                  Unlinked devices have no screen time limits, bedtime, or app rules. Activity is monitored and you can manually lock any device or link it to a child.
                </p>
              </div>
              {children.length === 0 && (
                <button
                  onClick={openCreateChildModal}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold whitespace-nowrap flex items-center gap-1.5"
                >
                  <PlusCircle className="w-4 h-4" /> Create a Child to Link Devices
                </button>
              )}
            </div>

            {unlinkedDevices.length === 0 ? (
              <div className="bg-white/70 border border-slate-200 rounded-2xl p-10 text-center text-slate-500">
                <Laptop className="w-10 h-10 mx-auto mb-3 text-slate-400" />
                <p className="text-sm font-medium text-slate-700">No unlinked devices</p>
                <p className="text-xs mt-1">
                  When a new device connects for the first time, it will appear here until you link it to a child.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {unlinkedDevices.map((dev) => (
                  <div
                    key={dev.deviceId}
                    className="bg-white/80 border border-slate-200 rounded-2xl p-5 shadow-md flex flex-col gap-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <Monitor className="w-4 h-4 text-slate-600" />
                          <h3 className="font-bold text-base text-slate-900 font-mono">{dev.deviceId}</h3>
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${
                              dev.session?.connected
                                ? 'bg-emerald-500/10 text-emerald-700 border border-emerald-500/20'
                                : 'bg-slate-100 text-slate-500'
                            }`}
                          >
                            {dev.session?.connected ? 'Online' : 'Offline'}
                          </span>
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
                            {dev.platform === 'macos' ? 'macOS' : 'Windows'}
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 mt-1">
                          Usage today: <span className="font-semibold text-slate-800">{formatSeconds(dev.usageToday?.totalActiveSeconds || 0)}</span>
                          {' · '}
                          Last activity: {dev.session?.lastHeartbeat ? new Date(dev.session.lastHeartbeat).toLocaleTimeString() : 'Never'}
                        </p>
                      </div>

                      <button
                        onClick={() => handleRemoveDevice(dev.deviceId)}
                        className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition"
                        title={`Remove device ${dev.deviceId}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>

                    {/* Current app */}
                    <div className="bg-slate-100/80 border border-slate-200 rounded-xl p-3 flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        {getCategoryIcon(dev.session?.category || 'Other')}
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-slate-900 truncate">
                            {dev.session?.currentApp
                              ? appLabelForDevice(dev, dev.session.currentApp)
                              : 'No active app reported'}
                          </div>
                          <div className="text-xs text-slate-500 truncate">
                            {dev.session?.windowTitle || 'Waiting for activity...'}
                          </div>
                        </div>
                      </div>
                      {dev.session?.currentApp && (
                        <button
                          onClick={() => handleKillActiveApp(dev)}
                          className="px-2.5 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-600 border border-red-500/20 text-xs font-medium flex items-center gap-1 whitespace-nowrap"
                        >
                          <XOctagon className="w-3.5 h-3.5" /> Close App
                        </button>
                      )}
                    </div>

                    {/* Controls: Manual Lock + Link to child */}
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200">
                      <button
                        onClick={() => handleToggleDeviceManualLock(dev)}
                        className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold transition-all ${
                          dev.manualLock
                            ? 'bg-red-600 hover:bg-red-500 text-white shadow'
                            : 'bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300'
                        }`}
                      >
                        {dev.manualLock ? (
                          <>
                            <Lock className="w-3.5 h-3.5" /> Locked (Click to Unlock)
                          </>
                        ) : (
                          <>
                            <Unlock className="w-3.5 h-3.5 text-emerald-600" /> Manual Lock
                          </>
                        )}
                      </button>

                      <div className="flex items-center gap-2">
                        <Link2 className="w-4 h-4 text-blue-600" />
                        <select
                          aria-label={`Link ${dev.deviceId} to child`}
                          defaultValue=""
                          onChange={(e) => {
                            if (e.target.value) {
                              handleLinkDevice(dev.deviceId, e.target.value);
                            }
                          }}
                          className="bg-white border border-slate-300 text-slate-800 text-xs rounded-xl px-3 py-2 font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                        >
                          <option value="" disabled>
                            Link to child...
                          </option>
                          {children.map((c) => (
                            <option key={c.child.id} value={c.child.id}>
                              {c.child.name}
                            </option>
                          ))}
                        </select>
                      </div>

                      <button
                        onClick={() => {
                          setSelectedDeviceId(dev.deviceId);
                          setActiveTab(activeTab === 'analytics' && selectedDeviceId === dev.deviceId ? 'monitor' : 'analytics');
                        }}
                        className="text-xs font-semibold text-blue-600 hover:underline flex items-center gap-1"
                      >
                        <BarChart3 className="w-3.5 h-3.5" />
                        {activeTab === 'analytics' && selectedDeviceId === dev.deviceId ? 'Hide Timeline' : 'Timeline'}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Optional timeline inspection for an unlinked device (no policy / no category editor) */}
            {activeTab === 'analytics' && inspectedDevice && !inspectedDevice.childId && (
              <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-base font-bold text-slate-900">
                      Activity Timeline — <span className="font-mono">{inspectedDevice.deviceId}</span>
                    </h3>
                    <p className="text-xs text-slate-500">Per-device activity log for {selectedDate}</p>
                  </div>
                  <input
                    type="date"
                    value={selectedDate}
                    onChange={(e) => {
                      setSelectedDate(e.target.value);
                      setSelectedHour(null);
                    }}
                    className="bg-slate-100 border border-slate-300 rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-800"
                  />
                </div>
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left text-xs text-slate-700">
                    <thead className="bg-slate-100 text-slate-500 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="py-2.5 px-4">Time</th>
                        <th className="py-2.5 px-4">Application</th>
                        <th className="py-2.5 px-4">Category</th>
                        <th className="py-2.5 px-4">Window Title</th>
                        <th className="py-2.5 px-4 text-right">Duration</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200">
                      {filteredTimeline.map((log) => (
                        <tr key={log.id}>
                          <td className="py-2.5 px-4 font-mono whitespace-nowrap">
                            {new Date(log.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                          </td>
                          <td className="py-2.5 px-4 font-semibold text-slate-900">
                            {appLabelForDevice(inspectedDevice, log.app)}
                          </td>
                          <td className="py-2.5 px-4">
                            <span className={`px-2 py-0.5 rounded text-[11px] font-medium border ${getCategoryBadgeClass(log.category)}`}>
                              {log.category}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 max-w-md truncate">{log.windowTitle || '<No title>'}</td>
                          <td className="py-2.5 px-4 text-right font-mono text-blue-600">{formatSeconds(log.durationSeconds)}</td>
                        </tr>
                      ))}
                      {filteredTimeline.length === 0 && (
                        <tr>
                          <td colSpan={5} className="py-8 text-center text-slate-500">
                            No activity recorded for this date.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ========== VIEW B: SELECTED CHILD ========== */}
        {!isUnlinkedView && selectedChild && selectedChildSummary && (
          <div className="flex flex-col gap-6">
            {/* Child Header Banner */}
            <div className="bg-white/80 border border-slate-200 rounded-2xl p-5 shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h2 className="text-xl font-bold text-slate-900">{selectedChild.name}</h2>
                  <span className="text-xs font-mono px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                    {selectedChild.timeZone}
                  </span>
                  <button
                    onClick={() => openEditChildModal(selectedChild)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200"
                    title="Rename child or change time zone"
                  >
                    <Pencil className="w-3.5 h-3.5" /> Edit
                  </button>
                  <button
                    onClick={() => handleDeleteChild(selectedChild)}
                    disabled={viewDevices.length > 0}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-slate-100 hover:bg-red-50 text-slate-600 hover:text-red-600 border border-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                    title={
                      viewDevices.length > 0
                        ? 'Unlink or move all devices before deleting this child'
                        : `Delete ${selectedChild.name}`
                    }
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Delete
                  </button>
                </div>
                <p className="text-xs text-slate-500 mt-1">
                  One shared policy and merged daily usage across {viewDevices.length}{' '}
                  {viewDevices.length === 1 ? 'linked device' : 'linked devices'}. Overlapping use counts once.
                </p>
              </div>

              {/* Child Emergency Lock (locks ALL linked devices) */}
              <button
                onClick={() => handleToggleChildEmergencyLock(selectedChild)}
                className={`flex items-center justify-center gap-2 px-4 py-2.5 min-h-[42px] rounded-xl text-xs font-semibold tracking-wide transition-all shadow-md ${
                  selectedChild.emergencyLock
                    ? 'bg-red-600 hover:bg-red-500 text-white shadow-red-900/30 ring-2 ring-red-400'
                    : 'bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300'
                }`}
              >
                {selectedChild.emergencyLock ? (
                  <>
                    <Lock className="w-4 h-4" />
                    <span>ALL DEVICES LOCKED (Click to Unlock)</span>
                  </>
                ) : (
                  <>
                    <Unlock className="w-4 h-4 text-emerald-600" />
                    <span>Lock All Devices</span>
                  </>
                )}
              </button>
            </div>

            {/* Child Navigation Tabs */}
            <div className="relative">
              <div className="flex border-b border-slate-200 gap-2 overflow-x-auto pb-1 snap-x no-scrollbar [&>button]:snap-start">
                <button
                  onClick={() => setActiveTab('monitor')}
                  className={`pb-3 px-4 text-sm font-semibold flex items-center gap-2 border-b-2 transition-all whitespace-nowrap ${
                    activeTab === 'monitor'
                      ? 'border-blue-500 text-blue-600'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Monitor className="w-4 h-4" /> Overview & Devices
                </button>
                <button
                  onClick={() => setActiveTab('analytics')}
                  className={`pb-3 px-4 text-sm font-semibold flex items-center gap-2 border-b-2 transition-all whitespace-nowrap ${
                    activeTab === 'analytics'
                      ? 'border-blue-500 text-blue-600'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <BarChart3 className="w-4 h-4" /> Usage History & Timeline
                </button>
                <button
                  onClick={() => setActiveTab('limits')}
                  className={`pb-3 px-4 text-sm font-semibold flex items-center gap-2 border-b-2 transition-all whitespace-nowrap ${
                    activeTab === 'limits'
                      ? 'border-blue-500 text-blue-600'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Sliders className="w-4 h-4" /> Time Quotas & Bedtime
                </button>
                <button
                  onClick={() => setActiveTab('apps')}
                  className={`pb-3 px-4 text-sm font-semibold flex items-center gap-2 border-b-2 transition-all whitespace-nowrap ${
                    activeTab === 'apps'
                      ? 'border-blue-500 text-blue-600'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Settings className="w-4 h-4" /> App Rules
                </button>
              </div>
              <div className="sm:hidden pointer-events-none absolute right-0 top-0 bottom-1 w-8 bg-gradient-to-l from-slate-200 to-transparent" />
            </div>

            {/* TAB 1: OVERVIEW & LINKED DEVICES */}
            {activeTab === 'monitor' && (
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                {/* Linked Devices Column */}
                <div className="lg:col-span-2 flex flex-col gap-4">
                  {/* Quick Grant Time Bar (applies to the child) */}
                  <div className="bg-white/80 border border-slate-200 rounded-2xl p-4 shadow-md flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Clock className="w-4 h-4 text-blue-600" />
                      <span className="text-sm font-semibold text-slate-800">
                        Quick Grant Time ({selectedChild.name}):
                      </span>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        onClick={() => handleChildGrantTime(selectedChild, 15)}
                        className="px-3 py-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-700 border border-blue-500/30 rounded-lg text-xs font-semibold transition"
                      >
                        +15 Mins
                      </button>
                      <button
                        onClick={() => handleChildGrantTime(selectedChild, 30)}
                        className="px-3 py-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-700 border border-blue-500/30 rounded-lg text-xs font-semibold transition"
                      >
                        +30 Mins
                      </button>
                      <button
                        onClick={() => handleChildGrantTime(selectedChild, 60)}
                        className="px-3 py-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-700 border border-blue-500/30 rounded-lg text-xs font-semibold transition"
                      >
                        +1 Hour
                      </button>
                      <button
                        onClick={() => handleChildGrantTime(selectedChild, -15)}
                        className="px-3 py-2 bg-slate-200/60 hover:bg-slate-200 text-slate-700 border border-slate-300 rounded-lg text-xs font-semibold transition"
                        title="Remove 15 minutes today"
                      >
                        −15 Mins
                      </button>
                      <button
                        onClick={() => handleChildClearBonus(selectedChild)}
                        disabled={(selectedChild.bonusSecondsToday || 0) <= 0}
                        className="px-3 py-2 bg-rose-600/20 hover:bg-rose-600/30 text-rose-700 border border-rose-500/30 rounded-lg text-xs font-semibold transition disabled:opacity-40 disabled:cursor-not-allowed"
                        title="Remove all bonus time granted today"
                      >
                        Clear Bonus
                        {(selectedChild.bonusSecondsToday || 0) > 0
                          ? ` (${Math.round(selectedChild.bonusSecondsToday / 60)}m)`
                          : ''}
                      </button>
                    </div>
                  </div>

                  {/* Linked Devices List */}
                  {viewDevices.length === 0 ? (
                    <div className="bg-white/70 border border-slate-200 rounded-2xl p-8 text-center text-slate-500">
                      <Monitor className="w-8 h-8 mx-auto mb-2 text-slate-400" />
                      <p className="text-sm font-medium text-slate-700">No devices linked to {selectedChild.name} yet</p>
                      <p className="text-xs mt-1">
                        Open the <button onClick={() => setSelectedView(UNLINKED_VIEW)} className="text-blue-600 font-semibold hover:underline">Unlinked devices</button> section to link a device.
                      </p>
                    </div>
                  ) : (
                    viewDevices.map((dev) => (
                      <div
                        key={dev.deviceId}
                        className="bg-white/80 border border-slate-200 rounded-2xl p-5 shadow-md flex flex-col gap-4"
                      >
                        <div className="flex items-start justify-between gap-3 flex-wrap">
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <Monitor className="w-4 h-4 text-blue-600" />
                              <h3 className="text-base font-bold text-slate-900 font-mono">{dev.deviceId}</h3>
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium ${
                                  dev.session?.connected
                                    ? 'bg-emerald-500/10 text-emerald-700 border border-emerald-500/20'
                                    : 'bg-slate-100 text-slate-500'
                                }`}
                              >
                                {dev.session?.connected ? 'Online' : 'Offline'}
                              </span>
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600 border border-slate-200">
                                {dev.platform === 'macos' ? 'macOS' : 'Windows'}
                              </span>
                              {dev.session?.isIdle && (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-500/10 text-amber-700 border border-amber-500/20">
                                  Idle ({Math.floor((dev.session.idleSeconds || 0) / 60)}m)
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-500 mt-1">
                              Device usage today:{' '}
                              <span className="font-semibold text-slate-800">
                                {formatSeconds(dev.usageToday?.totalActiveSeconds || 0)}
                              </span>
                              {' · '}
                              Last activity:{' '}
                              {dev.session?.lastHeartbeat
                                ? new Date(dev.session.lastHeartbeat).toLocaleTimeString()
                                : 'Never'}
                            </div>
                          </div>

                          {/* Per-device Manual Lock */}
                          <div className="flex items-center gap-2">
                            <button
                              onClick={() => handleToggleDeviceManualLock(dev)}
                              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                                dev.manualLock
                                  ? 'bg-red-600 hover:bg-red-500 text-white shadow'
                                  : 'bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300'
                              }`}
                              title="Lock or unlock only this device"
                            >
                              {dev.manualLock ? (
                                <>
                                  <Lock className="w-3.5 h-3.5" /> Device Locked
                                </>
                              ) : (
                                <>
                                  <Unlock className="w-3.5 h-3.5 text-emerald-600" /> Lock Device
                                </>
                              )}
                            </button>
                            <button
                              onClick={() => handleRemoveDevice(dev.deviceId)}
                              className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 transition"
                              title={`Remove device ${dev.deviceId}`}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>

                        {/* Active App Box */}
                        <div className="bg-slate-100/80 border border-slate-200 rounded-xl p-4 flex items-start justify-between gap-4">
                          <div className="flex items-start gap-3 min-w-0">
                            <div className="p-2.5 bg-white rounded-xl border border-slate-200 mt-0.5">
                              {getCategoryIcon(dev.session?.category || 'Other')}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-bold text-slate-900 truncate">
                                  {dev.session?.currentApp
                                    ? appLabelForDevice(dev, dev.session.currentApp)
                                    : 'No active app reported yet'}
                                </span>
                                {dev.session?.category && (
                                  <span className="text-[11px] px-2 py-0.5 rounded bg-white text-slate-700 border border-slate-300">
                                    {dev.session.category}
                                  </span>
                                )}
                              </div>
                              {dev.session?.currentApp &&
                                appLabelForDevice(dev, dev.session.currentApp) !== dev.session.currentApp && (
                                  <p className="text-[11px] font-mono text-slate-500 mt-0.5">
                                    {dev.session.currentApp}
                                  </p>
                                )}
                              <p className="text-xs text-slate-500 line-clamp-2 mt-0.5">
                                {dev.session?.windowTitle || 'Client waiting for active session...'}
                              </p>
                            </div>
                          </div>

                          {dev.session?.currentApp && (
                            <button
                              onClick={() => handleKillActiveApp(dev)}
                              className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-600 border border-red-500/30 text-xs font-medium flex items-center gap-1.5 whitespace-nowrap"
                            >
                              <XOctagon className="w-3.5 h-3.5" /> Close App
                            </button>
                          )}
                        </div>

                        {/* Device footer: Move / Unlink + Inspect Timeline */}
                        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-200/80 text-xs">
                          <div className="flex items-center gap-2">
                            <span className="text-slate-500">Assigned to:</span>
                            <select
                              aria-label={`Assign ${dev.deviceId} to child`}
                              value={dev.childId || ''}
                              onChange={(e) => {
                                const val = e.target.value;
                                handleLinkDevice(dev.deviceId, val === '' ? null : val);
                              }}
                              className="bg-slate-100 border border-slate-300 text-slate-800 text-xs rounded-lg px-2.5 py-1.5 font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                            >
                              {children.map((c) => (
                                <option key={c.child.id} value={c.child.id}>
                                  {c.child.name}
                                </option>
                              ))}
                              <option value="">Unlink device</option>
                            </select>
                          </div>

                          <button
                            onClick={() => {
                              setSelectedDeviceId(dev.deviceId);
                              setActiveTab('analytics');
                            }}
                            className="text-blue-600 hover:underline font-semibold flex items-center gap-1"
                          >
                            <BarChart3 className="w-3.5 h-3.5" /> View Timeline & Telemetry
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Child's Merged Daily Screen Allowance Card */}
                <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md flex flex-col justify-between h-fit">
                  <div>
                    <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2 mb-1">
                      <Clock className="w-5 h-5 text-indigo-600" /> {selectedChild.name}&apos;s Daily Allowance
                    </h3>
                    <p className="text-[11px] text-slate-500 mb-4">
                      Merged across linked devices (overlapping use counts once)
                    </p>

                    <div className="text-center py-4">
                      <div className="text-4xl font-extrabold text-slate-900 tracking-tight mb-1">
                        {formatSeconds(childTotalUsed)}
                      </div>
                      <div className="text-xs text-slate-500 font-medium">
                        of {formatSeconds(childTotalLimit)} daily limit
                      </div>
                    </div>

                    <div className="w-full bg-slate-100 rounded-full h-3 overflow-hidden mb-4">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${
                          childPercentUsed >= 90
                            ? 'bg-red-500'
                            : childPercentUsed >= 70
                            ? 'bg-amber-500'
                            : 'bg-blue-500'
                        }`}
                        style={{ width: `${childPercentUsed}%` }}
                      />
                    </div>

                    <div className="flex justify-between text-xs text-slate-500 mb-6">
                      <span>{childPercentUsed}% Used</span>
                      <span>{formatSeconds(Math.max(0, childTotalLimit - childTotalUsed))} Remaining</span>
                    </div>

                    <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
                      Category Breakdown Today
                    </h4>
                    <div className="flex flex-col gap-2">
                      {Object.entries(selectedChildSummary.usageToday?.categorySeconds || {})
                        .filter(([, sec]) => sec > 0)
                        .sort((a, b) => b[1] - a[1])
                        .map(([cat, sec]) => (
                          <div key={cat} className="flex items-center justify-between text-sm py-1 border-b border-slate-200/60">
                            <div className="flex items-center gap-2">
                              {getCategoryIcon(cat)}
                              <span className="text-slate-700 font-medium">{cat}</span>
                            </div>
                            <span className="text-slate-500 font-mono text-xs">{formatSeconds(sec)}</span>
                          </div>
                        ))}
                      {Object.values(selectedChildSummary.usageToday?.categorySeconds || {}).every((s) => !s) && (
                        <div className="text-xs text-slate-500 italic py-2">
                          No category activity recorded today yet.
                        </div>
                      )}
                    </div>
                  </div>

                  {selectedChild.bonusSecondsToday !== 0 && (
                    <div
                      className={`mt-4 p-2.5 rounded-lg text-xs text-center font-medium border ${
                        selectedChild.bonusSecondsToday > 0
                          ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-700'
                          : 'bg-amber-500/10 border-amber-500/20 text-amber-700'
                      }`}
                    >
                      {selectedChild.bonusSecondsToday > 0 ? '+' : ''}
                      {Math.round(selectedChild.bonusSecondsToday / 60)} mins today-only adjustment active
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TAB 2: USAGE HISTORY & TIMELINE */}
            {activeTab === 'analytics' && (
              <div className="flex flex-col gap-6">
                {/* Toolbar: Device selector & Date selector */}
                <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2 mb-1">
                      <Calendar className="w-5 h-5 text-blue-600" />
                      <h3 className="text-lg font-bold text-slate-900">Usage History & Timeline</h3>
                    </div>
                    <p className="text-xs text-slate-500">
                      14-day merged usage for {selectedChild.name}, plus per-device hourly breakdown, timeline, and telemetry.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    {viewDevices.length > 0 && (
                      <select
                        value={selectedDeviceId}
                        onChange={(e) => setSelectedDeviceId(e.target.value)}
                        className="bg-slate-100 border border-slate-300 text-slate-800 text-xs rounded-xl px-3 py-2 font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                      >
                        {viewDevices.map((d) => (
                          <option key={d.deviceId} value={d.deviceId}>
                            {d.deviceId} ({d.platform === 'macos' ? 'macOS' : 'Windows'})
                          </option>
                        ))}
                      </select>
                    )}

                    <div className="flex items-center gap-2 bg-slate-200/80 p-1.5 rounded-xl border border-slate-200">
                      <button
                        onClick={() => {
                          const d = new Date(selectedDate);
                          d.setDate(d.getDate() - 1);
                          setSelectedDate(d.toISOString().split('T')[0]);
                          setSelectedHour(null);
                        }}
                        className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 hover:text-slate-900"
                        title="Previous Day"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>

                      <input
                        type="date"
                        value={selectedDate}
                        onChange={(e) => {
                          setSelectedDate(e.target.value);
                          setSelectedHour(null);
                        }}
                        className="bg-transparent text-sm text-slate-800 font-semibold px-2 py-1 focus:outline-none cursor-pointer"
                      />

                      <button
                        onClick={() => {
                          const d = new Date(selectedDate);
                          d.setDate(d.getDate() + 1);
                          setSelectedDate(d.toISOString().split('T')[0]);
                          setSelectedHour(null);
                        }}
                        className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 hover:text-slate-900"
                        title="Next Day"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>

                      {selectedDate !== todayStr && (
                        <button
                          onClick={() => {
                            setSelectedDate(todayStr);
                            setSelectedHour(null);
                          }}
                          className="ml-2 px-2.5 py-1 text-xs font-semibold bg-blue-600/20 text-blue-600 hover:bg-blue-600/30 rounded-lg border border-blue-500/30"
                        >
                          Today
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* 14-Day Child Merged Lookback */}
                {dailyHistory.length > 0 && (
                  <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md">
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <History className="w-5 h-5 text-blue-600" />
                        <h3 className="text-base font-semibold text-slate-900">
                          Past 14-Day Merged Usage ({selectedChild.name})
                        </h3>
                      </div>
                      <span className="text-xs text-slate-500">Click any day to inspect</span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2">
                      {dailyHistory.map((day) => {
                        const isSelected = day.date === selectedDate;
                        return (
                          <button
                            key={day.date}
                            onClick={() => {
                              setSelectedDate(day.date);
                              setSelectedHour(null);
                            }}
                            className={`p-3 rounded-xl border text-left transition-all ${
                              isSelected
                                ? 'bg-blue-600/20 border-blue-500 text-slate-900 ring-1 ring-blue-500'
                                : 'bg-slate-200/60 border-slate-200/80 hover:bg-slate-100/50 text-slate-700'
                            }`}
                          >
                            <div className="text-xs text-slate-500 font-medium">{day.date}</div>
                            <div className="text-sm font-bold mt-1 text-blue-600">
                              {formatSeconds(day.totalActiveSeconds)}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {viewDevices.length === 0 ? (
                  <div className="bg-white/70 border border-slate-200 rounded-2xl p-8 text-center text-slate-500">
                    No devices linked to {selectedChild.name} to inspect per-device timelines.
                  </div>
                ) : (
                  <>
                    {/* Metrics Overview Cards for selected device */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                      <div className="bg-white/80 border border-slate-200 rounded-xl p-4 flex items-center gap-3">
                        <div className="p-3 bg-blue-600/10 border border-blue-500/20 rounded-xl text-blue-600">
                          <Clock className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="text-xs text-slate-500 font-medium">Device Screen Time</div>
                          <div className="text-xl font-bold text-slate-900 mt-0.5">
                            {formatSeconds(selectedDateTotalSeconds)}
                          </div>
                        </div>
                      </div>
                      <div className="bg-white/80 border border-slate-200 rounded-xl p-4 flex items-center gap-3">
                        <div className="p-3 bg-indigo-600/10 border border-indigo-500/20 rounded-xl text-indigo-600">
                          <TrendingUp className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="text-xs text-slate-500 font-medium">Peak Active Hour</div>
                          <div className="text-xl font-bold text-slate-900 mt-0.5">
                            {peakHourEntry && peakHourEntry.totalSeconds > 0
                              ? `${String(peakHourEntry.hour).padStart(2, '0')}:00 (${formatSecondsShort(peakHourEntry.totalSeconds)})`
                              : 'None'}
                          </div>
                        </div>
                      </div>
                      <div className="bg-white/80 border border-slate-200 rounded-xl p-4 flex items-center gap-3">
                        <div className="p-3 bg-purple-600/10 border border-purple-500/20 rounded-xl text-purple-600">
                          <Gamepad2 className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="text-xs text-slate-500 font-medium">Top App Used</div>
                          <div className="text-xl font-bold text-slate-900 mt-0.5 truncate max-w-[150px]">
                            {topApp ? appLabelForDevice(inspectedDevice, topApp[0]) : 'None'}
                          </div>
                        </div>
                      </div>
                      <div className="bg-white/80 border border-slate-200 rounded-xl p-4 flex items-center gap-3">
                        <div className="p-3 bg-emerald-600/10 border border-emerald-500/20 rounded-xl text-emerald-600">
                          <History className="w-5 h-5" />
                        </div>
                        <div>
                          <div className="text-xs text-slate-500 font-medium">Recorded Log Events</div>
                          <div className="text-xl font-bold text-slate-900 mt-0.5">{timelineData.length} events</div>
                        </div>
                      </div>
                    </div>

                    {/* 24-Hour Distribution Chart */}
                    <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md">
                      <div className="flex items-center justify-between mb-4">
                        <div className="flex items-center gap-2">
                          <BarChart3 className="w-5 h-5 text-blue-600" />
                          <h3 className="text-base font-semibold text-slate-900">
                            24-Hour Distribution ({selectedDeviceId})
                          </h3>
                        </div>
                        <div className="flex items-center gap-3 text-xs">
                          {selectedHour !== null && (
                            <button
                              onClick={() => setSelectedHour(null)}
                              className="text-blue-600 hover:underline font-medium"
                            >
                              Showing {String(selectedHour).padStart(2, '0')}:00 only (Reset)
                            </button>
                          )}
                          <span className="text-slate-500">Click any bar to filter timeline</span>
                        </div>
                      </div>

                      <div className="h-44 flex items-end gap-1.5 pt-6 pb-2 px-2 bg-slate-200/60 rounded-xl border border-slate-200/60 overflow-x-auto">
                        {Array.from({ length: 24 }).map((_, h) => {
                          const entry = hourlyData.find((item) => item.hour === h) || {
                            hour: h,
                            totalSeconds: 0,
                            categorySeconds: {},
                            appSeconds: {}
                          };
                          const heightPercent =
                            maxHourlySeconds > 0
                              ? Math.min(100, Math.round((entry.totalSeconds / maxHourlySeconds) * 100))
                              : 0;
                          const isSelected = selectedHour === h;
                          const hasActivity = entry.totalSeconds > 0;

                          return (
                            <div
                              key={h}
                              onClick={() => setSelectedHour(isSelected ? null : h)}
                              className={`flex-1 min-w-[28px] flex flex-col items-center justify-end h-full group cursor-pointer transition-all ${
                                isSelected ? 'opacity-100 ring-2 ring-blue-400 rounded-lg' : 'opacity-80 hover:opacity-100'
                              }`}
                            >
                              <div className="opacity-0 group-hover:opacity-100 pointer-events-none transition-opacity text-[10px] bg-slate-100 text-slate-900 px-2 py-0.5 rounded shadow-lg mb-1 whitespace-nowrap z-10 border border-slate-300">
                                {String(h).padStart(2, '0')}:00 - {formatSeconds(entry.totalSeconds)}
                              </div>
                              <div className="w-full bg-slate-100/50 rounded-t-md h-full flex items-end">
                                <div
                                  style={{ height: `${Math.max(hasActivity ? 8 : 2, heightPercent)}%` }}
                                  className={`w-full rounded-t-md transition-all duration-300 ${
                                    isSelected
                                      ? 'bg-blue-400'
                                      : hasActivity
                                      ? 'bg-gradient-to-t from-blue-600 to-indigo-500 group-hover:from-blue-500 group-hover:to-indigo-400'
                                      : 'bg-slate-100/40'
                                  }`}
                                />
                              </div>
                              <div className="text-[10px] text-slate-500 group-hover:text-slate-700 mt-2 font-mono">
                                {h % 3 === 0 ? String(h).padStart(2, '0') : ''}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Granular Timeline Feed */}
                    <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6">
                        <div>
                          <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                            <Activity className="w-5 h-5 text-blue-600" /> Granular Timeline Feed
                          </h3>
                          <p className="text-xs text-slate-500 mt-0.5">
                            Changing an app&apos;s category saves it on {selectedChild.name}&apos;s policy and updates history.
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            value={categoryFilter}
                            onChange={(e) => setCategoryFilter(e.target.value)}
                            className="bg-slate-100 border border-slate-300 text-slate-800 text-xs rounded-xl px-3 py-2 font-medium"
                          >
                            <option value="All">All Categories</option>
                            {ALL_CATEGORIES.map((c) => (
                              <option key={c} value={c}>{c}</option>
                            ))}
                          </select>

                          <div className="relative">
                            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                            <input
                              type="text"
                              placeholder="Search app or window..."
                              value={timelineSearch}
                              onChange={(e) => setTimelineSearch(e.target.value)}
                              className="bg-slate-100 border border-slate-300 text-slate-800 text-xs rounded-xl pl-9 pr-3 py-2 placeholder-slate-400"
                            />
                          </div>
                        </div>
                      </div>

                      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-slate-200/40">
                        <table className="w-full text-left text-xs text-slate-700">
                          <thead className="bg-white/90 text-slate-500 font-semibold border-b border-slate-200">
                            <tr>
                              <th className="py-3 px-4">Time</th>
                              <th className="py-3 px-4">Application</th>
                              <th className="py-3 px-4">Category</th>
                              <th className="py-3 px-4">Window / Page Title</th>
                              <th className="py-3 px-4 text-right">Duration</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200/60">
                            {filteredTimeline.map((log) => {
                              const startDate = new Date(log.timestamp);
                              const endDate = log.endTime
                                ? new Date(log.endTime)
                                : new Date(startDate.getTime() + log.durationSeconds * 1000);
                              const startStr = startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                              const endStr = endDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                              const timeDisplay = log.durationSeconds >= 10 ? `${startStr} – ${endStr}` : startStr;
                              return (
                                <tr key={log.id} className="hover:bg-slate-100/30">
                                  <td className="py-3 px-4 font-mono whitespace-nowrap">{timeDisplay}</td>
                                  <td className="py-3 px-4 font-semibold text-slate-900 whitespace-nowrap">
                                    <div className="flex items-center gap-2">
                                      {getCategoryIcon(log.category)}
                                      <span title={log.app}>{appLabelForDevice(inspectedDevice, log.app)}</span>
                                    </div>
                                  </td>
                                  <td className="py-3 px-4 whitespace-nowrap">
                                    <select
                                      value={log.category}
                                      disabled={savingCategoryApp === log.app}
                                      onChange={(e) => handleChangeChildAppCategory(selectedChild.id, log.app, e.target.value)}
                                      className={`px-2 py-0.5 rounded text-[11px] font-medium border cursor-pointer disabled:opacity-50 ${getCategoryBadgeClass(log.category)}`}
                                    >
                                      {ALL_CATEGORIES.map((c) => (
                                        <option key={c} value={c} className="bg-white text-slate-800">{c}</option>
                                      ))}
                                    </select>
                                  </td>
                                  <td className="py-3 px-4 max-w-md truncate" title={log.windowTitle}>
                                    {log.windowTitle || '<No title>'}
                                  </td>
                                  <td className="py-3 px-4 text-right font-mono text-blue-600 whitespace-nowrap font-medium">
                                    {formatSeconds(log.durationSeconds)}
                                  </td>
                                </tr>
                              );
                            })}
                            {filteredTimeline.length === 0 && (
                              <tr>
                                <td colSpan={5} className="py-10 text-center text-slate-500">
                                  No activity records found for this date and filter selection.
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    {/* Deep Telemetry Section (YouTube & IM) */}
                    <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md flex flex-col gap-5">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200/80 pb-4">
                        <div>
                          <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                            <Activity className="w-5 h-5 text-red-600" /> Deep Telemetry: YouTube & IM Activity
                          </h3>
                          <p className="text-xs text-slate-500 mt-0.5">
                            Telemetry for <span className="font-mono text-slate-800">{selectedDeviceId}</span> on {selectedDate}.
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <div className="flex items-center bg-slate-200/80 p-1 rounded-xl border border-slate-200 text-xs font-semibold">
                            <button
                              onClick={() => setTelemetryTypeFilter('ALL')}
                              className={`px-3 py-1.5 rounded-lg ${telemetryTypeFilter === 'ALL' ? 'bg-blue-600 text-white' : 'text-slate-500'}`}
                            >
                              All ({filteredTelemetry.length})
                            </button>
                            <button
                              onClick={() => setTelemetryTypeFilter('YOUTUBE')}
                              className={`px-3 py-1.5 rounded-lg flex items-center gap-1 ${telemetryTypeFilter === 'YOUTUBE' ? 'bg-red-600 text-white' : 'text-slate-500'}`}
                            >
                              <Youtube className="w-3.5 h-3.5" /> YouTube ({youtubeTelemetry.length})
                            </button>
                            <button
                              onClick={() => setTelemetryTypeFilter('IM_MESSAGE')}
                              className={`px-3 py-1.5 rounded-lg flex items-center gap-1 ${telemetryTypeFilter === 'IM_MESSAGE' ? 'bg-emerald-600 text-white' : 'text-slate-500'}`}
                            >
                              <Send className="w-3.5 h-3.5" /> IM ({imTelemetry.length})
                            </button>
                          </div>

                          <div className="relative">
                            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
                            <input
                              type="text"
                              placeholder="Search title, message, app..."
                              value={telemetrySearch}
                              onChange={(e) => setTelemetrySearch(e.target.value)}
                              className="bg-slate-100 border border-slate-300 text-slate-800 text-xs rounded-xl pl-9 pr-3 py-2"
                            />
                          </div>
                        </div>
                      </div>

                      <div className={`grid gap-6 ${telemetryTypeFilter === 'ALL' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'}`}>
                        {(telemetryTypeFilter === 'ALL' || telemetryTypeFilter === 'YOUTUBE') && (
                          <div className="flex flex-col bg-slate-200/40 border border-slate-200/80 rounded-xl p-4">
                            <div className="flex items-center justify-between mb-3">
                              <span className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                <Youtube className="w-4 h-4 text-red-500" /> YouTube Watch History
                              </span>
                              <span className="text-xs text-slate-500">{youtubeTelemetry.length}</span>
                            </div>
                            <div className="overflow-y-auto max-h-[360px] flex flex-col gap-2">
                              {youtubeTelemetry.map((t) => (
                                <div key={t.id} className="p-3 bg-white border border-slate-200 rounded-xl">
                                  <div className="text-sm font-medium text-slate-900 break-words">{t.titleOrText}</div>
                                  <div className="flex items-center justify-between text-xs text-slate-500 mt-1.5">
                                    <span className="font-mono">{t.app}</span>
                                    <span className="font-mono">{new Date(t.timestamp).toLocaleTimeString()}</span>
                                  </div>
                                </div>
                              ))}
                              {youtubeTelemetry.length === 0 && (
                                <div className="text-xs text-slate-500 italic py-8 text-center">No YouTube telemetry.</div>
                              )}
                            </div>
                          </div>
                        )}

                        {(telemetryTypeFilter === 'ALL' || telemetryTypeFilter === 'IM_MESSAGE') && (
                          <div className="flex flex-col bg-slate-200/40 border border-slate-200/80 rounded-xl p-4">
                            <div className="flex items-center justify-between mb-3">
                              <span className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                                <Send className="w-4 h-4 text-emerald-600" /> IM Messages
                              </span>
                              <span className="text-xs text-slate-500">{imTelemetry.length}</span>
                            </div>
                            <div className="overflow-y-auto max-h-[360px] flex flex-col gap-2">
                              {imTelemetry.map((t) => (
                                <div key={t.id} className="p-3 bg-white border border-slate-200 rounded-xl">
                                  <div className="text-sm font-medium text-slate-800 break-words">&ldquo;{t.titleOrText}&rdquo;</div>
                                  <div className="flex items-center justify-between text-xs text-slate-500 mt-1.5">
                                    <span className="font-mono text-emerald-600">{t.app}</span>
                                    <span className="font-mono">{new Date(t.timestamp).toLocaleTimeString()}</span>
                                  </div>
                                </div>
                              ))}
                              {imTelemetry.length === 0 && (
                                <div className="text-xs text-slate-500 italic py-8 text-center">No IM chat telemetry.</div>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* TAB 3: TIME QUOTAS & BEDTIME (CHILD POLICY) */}
            {activeTab === 'limits' && (
              <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md max-w-4xl flex flex-col gap-6">
                <div className="border-b border-slate-200 pb-4">
                  <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                    <Sliders className="w-5 h-5 text-blue-600" /> Time Quotas & Bedtime — {selectedChild.name}
                  </h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Shared across all devices linked to {selectedChild.name}. Day rollover and bedtime follow{' '}
                    <span className="font-mono font-semibold text-slate-700">{selectedChild.timeZone}</span>.
                  </p>
                </div>

                {/* Global daily limit */}
                <div>
                  <label className="block text-sm font-semibold text-slate-800 mb-2">
                    Daily Global Screen Time Limit:{' '}
                    <span className="text-blue-600">{formatSeconds(selectedChild.dailyGlobalLimitSeconds)}</span>
                  </label>
                  <input
                    type="range"
                    min="0"
                    max="86400"
                    step="1800"
                    value={selectedChild.dailyGlobalLimitSeconds}
                    onChange={(e) =>
                      handleSaveChildPolicy(selectedChild.id, {
                        ...selectedChild,
                        dailyGlobalLimitSeconds: Number(e.target.value)
                      })
                    }
                    className="w-full accent-blue-500 h-2 bg-slate-100 rounded-lg cursor-pointer"
                  />
                  <div className="flex justify-between text-xs text-slate-500 mt-1">
                    <span>Off (0h)</span>
                    <span>6 Hours</span>
                    <span>12 Hours</span>
                    <span>18 Hours</span>
                    <span>24h (Unlimited)</span>
                  </div>
                </div>

                {/* Per-weekday limits */}
                <div className="p-4 bg-slate-200/60 border border-slate-200 rounded-xl">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="text-sm font-semibold text-slate-800">Different limit each day of the week</span>
                    <input
                      type="checkbox"
                      className="w-4 h-4 accent-blue-600"
                      checked={Array.isArray(selectedChild.dailyLimitsByWeekday)}
                      onChange={(e) => toggleWeekdaySchedule(selectedChild, e.target.checked)}
                    />
                  </label>
                  {Array.isArray(selectedChild.dailyLimitsByWeekday) && (
                    <>
                      <p className="text-xs text-slate-500 mt-2 mb-3">
                        Hours per day. Leave blank to use the default limit above.
                      </p>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        {WEEKDAYS.map((day, i) => {
                          const secs = selectedChild.dailyLimitsByWeekday?.[i];
                          const hours = typeof secs === 'number' ? String(Math.round((secs / 3600) * 100) / 100) : '';
                          return (
                            <div key={`${selectedChild.id}-${day}`} className="flex flex-col gap-1">
                              <span className="text-xs font-medium text-slate-600">{day}</span>
                              <input
                                type="number"
                                min="0"
                                max="24"
                                step="0.5"
                                defaultValue={hours}
                                placeholder="default"
                                onBlur={(e) => {
                                  const next = e.target.value.trim() === '' ? '' : String(parseFloat(e.target.value));
                                  if (next !== hours) saveWeekdayLimit(selectedChild, i, e.target.value);
                                }}
                                className="w-full bg-white border border-slate-300 text-slate-900 text-sm rounded-lg px-2 py-1.5"
                              />
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>

                {/* Warning Threshold */}
                <div>
                  <label className="block text-sm font-semibold text-slate-800 mb-2">
                    Advance Warning Notification:{' '}
                    <span className="text-amber-600">
                      {Math.round((selectedChild.warningThresholdSeconds || 300) / 60)} minutes before lockout
                    </span>
                  </label>
                  <input
                    type="range"
                    min="60"
                    max="600"
                    step="60"
                    value={selectedChild.warningThresholdSeconds || 300}
                    onChange={(e) =>
                      handleSaveChildPolicy(selectedChild.id, {
                        ...selectedChild,
                        warningThresholdSeconds: Number(e.target.value)
                      })
                    }
                    className="w-full accent-amber-500 h-2 bg-slate-100 rounded-lg cursor-pointer"
                  />
                </div>

                {/* Bedtime Curfew */}
                <div className="p-4 bg-slate-200/60 border border-slate-200 rounded-xl">
                  <div className="flex items-center justify-between mb-3">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-800">Bedtime Curfew Lockout</h4>
                      <p className="text-xs text-slate-500">
                        Locks all of {selectedChild.name}&apos;s devices during sleeping hours ({selectedChild.timeZone}).
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={selectedChild.bedtime?.enabled}
                      onChange={(e) =>
                        handleSaveChildPolicy(selectedChild.id, {
                          ...selectedChild,
                          bedtime: { ...selectedChild.bedtime, enabled: e.target.checked }
                        })
                      }
                      className="w-5 h-5 accent-blue-600 rounded cursor-pointer"
                    />
                  </div>

                  {selectedChild.bedtime?.enabled && (
                    <div className="grid grid-cols-2 gap-4 pt-3 border-t border-slate-200">
                      <div>
                        <label className="block text-xs text-slate-500 mb-1">Curfew Start (Lock Devices)</label>
                        <input
                          type="time"
                          value={`${String(selectedChild.bedtime.startHour).padStart(2, '0')}:${String(selectedChild.bedtime.startMinute).padStart(2, '0')}`}
                          onChange={(e) => {
                            const [h, m] = e.target.value.split(':').map(Number);
                            handleSaveChildPolicy(selectedChild.id, {
                              ...selectedChild,
                              bedtime: { ...selectedChild.bedtime, startHour: h, startMinute: m }
                            });
                          }}
                          className="bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 w-full"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-500 mb-1">Curfew End (Unlock Devices)</label>
                        <input
                          type="time"
                          value={`${String(selectedChild.bedtime.endHour).padStart(2, '0')}:${String(selectedChild.bedtime.endMinute).padStart(2, '0')}`}
                          onChange={(e) => {
                            const [h, m] = e.target.value.split(':').map(Number);
                            handleSaveChildPolicy(selectedChild.id, {
                              ...selectedChild,
                              bedtime: { ...selectedChild.bedtime, endHour: h, endMinute: m }
                            });
                          }}
                          className="bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm text-slate-900 w-full"
                        />
                      </div>
                    </div>
                  )}

                  {selectedChild.bedtime?.enabled && (
                    <div className="mt-4 pt-3 border-t border-slate-200">
                      <label className="flex items-center justify-between cursor-pointer">
                        <span className="text-sm font-semibold text-slate-800">Different curfew each day of the week</span>
                        <input
                          type="checkbox"
                          className="w-4 h-4 accent-blue-600"
                          checked={Array.isArray(selectedChild.bedtime.byWeekday)}
                          onChange={(e) => toggleBedtimeByWeekday(selectedChild, e.target.checked)}
                        />
                      </label>
                      {Array.isArray(selectedChild.bedtime.byWeekday) && (
                        <>
                          <p className="text-xs text-slate-500 mt-2 mb-3">
                            Each row is the curfew that starts on that day. Overnight curfews end the next morning.
                          </p>
                          <div className="space-y-2">
                            {WEEKDAYS.map((day, i) => {
                              const bt = selectedChild.bedtime;
                              const override = bt.byWeekday?.[i] || null;
                              const win = override || bt;
                              const fmt = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
                              const inputClass = `bg-white border rounded-lg px-2 py-1.5 text-sm text-slate-900 w-full min-w-0 ${override ? 'border-blue-400' : 'border-slate-300'}`;
                              return (
                                <div key={day} className="grid grid-cols-[3rem_1fr_1fr] items-center gap-2">
                                  <div className="flex flex-col leading-tight">
                                    <span className={`text-xs font-medium ${override ? 'text-blue-700' : 'text-slate-600'}`}>{day}</span>
                                    {override ? (
                                      <button
                                        type="button"
                                        onClick={() => saveBedtimeDay(selectedChild, i, null)}
                                        className="text-[11px] text-blue-700 hover:underline text-left"
                                      >
                                        Reset
                                      </button>
                                    ) : (
                                      <span className="text-[11px] text-slate-400">default</span>
                                    )}
                                  </div>
                                  <input
                                    type="time"
                                    aria-label={`${day} curfew start`}
                                    value={fmt(win.startHour, win.startMinute)}
                                    onChange={(e) => {
                                      if (!e.target.value) return;
                                      const [h, m] = e.target.value.split(':').map(Number);
                                      saveBedtimeDay(selectedChild, i, { startHour: h, startMinute: m });
                                    }}
                                    className={inputClass}
                                  />
                                  <input
                                    type="time"
                                    aria-label={`${day} curfew end`}
                                    value={fmt(win.endHour, win.endMinute)}
                                    onChange={(e) => {
                                      if (!e.target.value) return;
                                      const [h, m] = e.target.value.split(':').map(Number);
                                      saveBedtimeDay(selectedChild, i, { endHour: h, endMinute: m });
                                    }}
                                    className={inputClass}
                                  />
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {/* Category Quotas */}
                <div>
                  <h4 className="text-sm font-semibold text-slate-800 mb-3">Category Quotas</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {['Games', 'Social', 'Browsers', 'Media'].map((cat) => {
                      const config = selectedChild.categoryLimits?.find((c) => c.category === cat);
                      const limit = config?.dailyLimitSeconds || 0;
                      const weekendOnly = Boolean(config?.weekendOnly);
                      const saveCategory = (patch: Partial<CategoryLimit>) => {
                        const existingLimits = [...(selectedChild.categoryLimits || [])];
                        const idx = existingLimits.findIndex((c) => c.category === cat);
                        const next = { category: cat, dailyLimitSeconds: limit, weekendOnly, ...patch };
                        if (idx >= 0) existingLimits[idx] = next;
                        else existingLimits.push(next);
                        handleSaveChildPolicy(selectedChild.id, { ...selectedChild, categoryLimits: existingLimits });
                      };
                      return (
                        <div key={cat} className="p-4 bg-slate-200/60 border border-slate-200 rounded-xl">
                          <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-2">
                              {getCategoryIcon(cat)}
                              <span className="text-sm font-semibold text-slate-900">{cat}</span>
                            </div>
                            <span className="text-xs text-blue-600 font-mono font-medium">
                              {limit > 0 ? formatSeconds(limit) : 'Unlimited'}
                              {weekendOnly && ' · Sat–Sun'}
                            </span>
                          </div>
                          <input
                            type="range"
                            min="0"
                            max="14400"
                            step="900"
                            value={limit}
                            onChange={(e) => saveCategory({ dailyLimitSeconds: Number(e.target.value) })}
                            className="w-full accent-blue-500 h-1.5 bg-slate-100 rounded-lg cursor-pointer"
                          />
                          <label className="flex items-center justify-between mt-3 cursor-pointer">
                            <span className="text-xs text-slate-600">Weekends only (blocked Mon–Fri)</span>
                            <input
                              type="checkbox"
                              className="w-4 h-4 accent-blue-600"
                              checked={weekendOnly}
                              onChange={(e) => saveCategory({ weekendOnly: e.target.checked })}
                            />
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* TAB 4: APP RULES (CHILD POLICY) */}
            {activeTab === 'apps' && (
              <div className="bg-white/80 border border-slate-200 rounded-2xl p-6 shadow-md flex flex-col gap-6">
                <div className="border-b border-slate-200 pb-4">
                  <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                    <Settings className="w-5 h-5 text-blue-600" /> Application Rules & Limits — {selectedChild.name}
                  </h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Shared across all linked devices. Use executable names for Windows (e.g. RobloxPlayerBeta.exe) and bundle identifiers for macOS (e.g. com.roblox.RobloxPlayer). Common apps are categorized automatically even without custom rules.
                  </p>
                </div>

                {/* Add App Form */}
                <div className="p-4 bg-slate-200/70 border border-slate-200 rounded-xl grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-xs text-slate-500 mb-1">App Identifier</label>
                    <input
                      type="text"
                      placeholder="e.g. RobloxPlayerBeta.exe or com.roblox.RobloxPlayer"
                      value={newAppExe}
                      onChange={(e) => setNewAppExe(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 mb-1">Display Name</label>
                    <input
                      type="text"
                      placeholder="e.g. Roblox"
                      value={newAppDisplayName}
                      onChange={(e) => setNewAppDisplayName(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-500 mb-1">Category</label>
                    <select
                      value={newAppCategory}
                      onChange={(e) => setNewAppCategory(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900"
                    >
                      {ALL_CATEGORIES.map((c) => (
                        <option key={c} value={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-end gap-2">
                    <div className="flex-1">
                      <label className="block text-xs text-slate-500 mb-1">Limit (Mins, opt)</label>
                      <input
                        type="number"
                        placeholder="e.g. 45"
                        value={newAppLimitMinutes}
                        onChange={(e) => setNewAppLimitMinutes(e.target.value ? Number(e.target.value) : '')}
                        className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <button
                      onClick={() => handleAddAppRule(selectedChild)}
                      className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 transition"
                    >
                      <PlusCircle className="w-4 h-4" /> Add Rule
                    </button>
                  </div>
                </div>

                {/* App Rules Table */}
                <div className="overflow-x-auto border border-slate-200 rounded-xl">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-200/80 text-slate-500 uppercase tracking-wider font-semibold border-b border-slate-200">
                      <tr>
                        <th className="px-4 py-3">App Identifier</th>
                        <th className="px-4 py-3">Display Name</th>
                        <th className="px-4 py-3">Category</th>
                        <th className="px-4 py-3">Daily Limit</th>
                        <th className="px-4 py-3">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/60 text-slate-700">
                      {selectedChild.appRules.map((rule) => (
                        <tr key={rule.executableName} className="hover:bg-slate-100/30">
                          <td className="px-4 py-3 font-mono text-slate-800">{rule.executableName}</td>
                          <td className="px-4 py-3 font-medium text-slate-900">{rule.displayName}</td>
                          <td className="px-4 py-3">
                            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-300">
                              {getCategoryIcon(rule.category)}
                              {rule.category}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            {rule.isBlockedAlways ? (
                              <span className="text-red-600 font-semibold">Blocked Always</span>
                            ) : rule.dailyLimitSeconds ? (
                              <span className="text-blue-600 font-medium">{formatSeconds(rule.dailyLimitSeconds)}</span>
                            ) : (
                              <span className="text-slate-500">Inherits category limit</span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <button
                              onClick={() => handleDeleteAppRule(selectedChild, rule.executableName)}
                              className="text-red-600 p-1 rounded hover:bg-red-500/10 transition"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </td>
                        </tr>
                      ))}
                      {selectedChild.appRules.length === 0 && (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center text-slate-500">
                            No custom app rules yet. Built-in Windows and macOS app categories still apply automatically.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      <footer className="border-t border-slate-300 py-4 text-center text-xs text-slate-600">
        Project Watchtower • Screen Time & Parental Control Platform
      </footer>
    </div>
  );
}
