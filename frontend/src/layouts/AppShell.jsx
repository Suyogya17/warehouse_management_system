import { useCallback, useEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import Button from "../components/Button";
import Icon from "../components/Icon";
import NotificationWatcher from "../components/NotificationWatcher";
import ChatWidget from "../components/ChatWidget";
import BookingExpiryReminder from "../components/BookingExpiryReminder";
import { normalizeRole } from "../utils/roles";
import { canAccessWarehouseBilling, canManageProductVisibility } from "../utils/pagePermissions";
import { api } from "../services/api";
import { formatNepaliDate } from "../utils/format";

const countryNames = {
  NP: "Nepal",
  IN: "India",
  CN: "China",
  US: "United States",
  GB: "United Kingdom",
};

const navByRole = {
  ADMIN: [
    { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
    { to: "/raw-materials", label: "Raw Materials", icon: "materials" },
    { to: "/finished-goods", label: "Production House Calculation", icon: "production" },
    { to: "/receive-stock", label: "Purchase", icon: "purchase" },
    { to: "/import-tracking", label: "Import Tracking", icon: "box" },
    { to: "/consumption", label: "Consumption", icon: "consumption" },
    { to: "/formulas", label: "Formulas", icon: "formulas" },
    { to: "/production", label: "Production", icon: "production" },
    { to: "/orders", label: "Orders", icon: "orders" },
    { to: "/stock-bookings", label: "Stock Bookings", icon: "box" },
    { to: "/take-order", label: "Take Customer Order", icon: "cart" },
    { to: "/party-order-report", label: "Party Order Report", icon: "ledger" },
    { to: "/order-shortage-history", label: "Shortage History", icon: "hidden" },
    { to: "/warehouse-billing", label: "Warehouse Billing", icon: "ledger" },
    { to: "/analytics", label: "Factory Analytics", icon: "dashboard" },
    { to: "/stock", label: "Stock", icon: "stock" },
    { to: "/warehouses", label: "Warehouses", icon: "box" },
    { to: "/permissions", label: "Permissions", icon: "permission" },
    { to: "/product-display", label: "Product Display", icon: "eye" },
    { to: "/open-products", label: "Open Products", icon: "eye" },
    { to: "/product-percentages", label: "Product Percentages", icon: "users" },
    { to: "/offers", label: "Offers", icon: "finishedGoods" },
    { to: "/gallery", label: "Gallery", icon: "image" },
    { to: "/advertisements", label: "Advertisements", icon: "image" },
    { to: "/on-hold", label: "On Hold", icon: "hidden" },
    { to: "/out-of-stock", label: "Out of Stock", icon: "finishedGoods" },
    { to: "/product-ledger", label:"Product Ledger", icon: "ledger"},
    { to: "/summary", label: "Summary", icon: "hidden" },
    { to: "/activity-logs", label: "Activity Logs", icon: "ledger" },
    { to: "/fiscal-years", label: "Fiscal Years", icon: "ledger" },
    { to: "/users", label: "Users", icon: "users" },
  ],

  CO_ADMIN: [
    { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
    { to: "/raw-materials", label: "Raw Materials", icon: "materials" },
    { to: "/finished-goods", label: "Production House Calculation", icon: "production" },
    { to: "/receive-stock", label: "Purchase", icon: "purchase" },
    { to: "/import-tracking", label: "Import Tracking", icon: "box" },
    { to: "/consumption", label: "Consumption", icon: "consumption" },
    { to: "/formulas", label: "Formulas", icon: "formulas" },
    { to: "/production", label: "Production", icon: "production" },
    { to: "/orders", label: "Orders", icon: "orders" },
    { to: "/stock-bookings", label: "Stock Bookings", icon: "box" },
    { to: "/take-order", label: "Take Customer Order", icon: "cart" },
    { to: "/party-order-report", label: "Party Order Report", icon: "ledger" },
    { to: "/order-shortage-history", label: "Shortage History", icon: "hidden" },
    { to: "/warehouse-billing", label: "Warehouse Billing", icon: "ledger" },
    { to: "/analytics", label: "Factory Analytics", icon: "dashboard" },
    { to: "/stock", label: "Stock", icon: "stock" },
    { to: "/warehouses", label: "Warehouses", icon: "box" },
    { to: "/permissions", label: "Permissions", icon: "permission" },
    { to: "/product-display", label: "Product Display", icon: "eye" },
    { to: "/open-products", label: "Open Products", icon: "eye" },
    { to: "/product-percentages", label: "Product Percentages", icon: "users" },
    { to: "/offers", label: "Offers", icon: "finishedGoods" },
    { to: "/gallery", label: "Gallery", icon: "image" },
    { to: "/advertisements", label: "Advertisements", icon: "image" },
    { to: "/on-hold", label: "On Hold", icon: "hidden" },
    { to: "/out-of-stock", label: "Out of Stock", icon: "finishedGoods" },
    { to: "/product-ledger", label:"Product Ledger", icon: "ledger"},
    { to: "/summary", label: "Summary", icon: "hidden" },
    { to: "/activity-logs", label: "Activity Logs", icon: "ledger" },
  ],

  MEMBER: [
    { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
    { to: "/finished-goods-member", label: "Our Products", icon: "finishedGoods" },
    { to: "/gallery", label: "Gallery", icon: "image" },
    { to: "/stock-member", label: "Stock", icon: "stock" },
    { to: "/warehouses", label: "Warehouses", icon: "box" },
    { to: "/product-ledger", label:"Product Ledger", icon: "ledger"},
    { to: "/summary", label: "Summary", icon: "hidden" },
  ],

  USER: [
    { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
    { to: "/finished-goods", label: "Our Products", icon: "finishedGoods" },
    { to: "/offers", label: "Offers", icon: "finishedGoods" },
    { to: "/gallery", label: "Gallery", icon: "image" },
    { to: "/order-customer", label: "Order", icon: "cart" },
    { to: "/my-bookings", label: "My Bookings", icon: "box" },
  ],

  ELDER: [
    { to: "/dashboard", label: "Dashboard", icon: "dashboard" },
    { to: "/elder-finished", label: "Our Products", icon: "finishedGoods" },
    { to: "/offers", label: "Offers", icon: "finishedGoods" },
    { to: "/gallery", label: "Gallery", icon: "image" },
  ],
};

const formatNotificationTime = (isoString) => {
  if (!isoString) return "";
  const date = new Date(isoString);
  if (isNaN(date.getTime())) return "";

  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return `BS ${formatNepaliDate(date)}, ${timeStr}`;
};

const hashText = (value) => {
  let hash = 0;
  const text = String(value || "");

  for (let index = 0; index < text.length; index += 1) {
    hash = (hash << 5) - hash + text.charCodeAt(index);
    hash |= 0;
  }

  return Math.abs(hash).toString(36);
};

const readLegacyNotifications = (userId) => {
  try {
    const saved = localStorage.getItem(`store-management:notification-inbox:${userId}`);
    const parsed = saved ? JSON.parse(saved) : [];

    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((item) => item?.title && item?.message)
      .map((item) => {
        const fingerprint = `${item.title}|${item.message}|${item.createdAt || ""}`;
        const uniqueKey = item.unique_key || `legacy:${hashText(fingerprint)}`;

        return {
          id: item.id || uniqueKey,
          unique_key: uniqueKey,
          title: item.title,
          message: item.message,
          tone: item.tone || "info",
          createdAt: item.createdAt,
          read: Boolean(item.read),
        };
      });
  } catch {
    return [];
  }
};

export default function AppShell() {
  const { token, user, logout } = useAuth();
  const location = useLocation();

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [chatUnreadCount, setChatUnreadCount] = useState(0);
  const [presenceSettings, setPresenceSettings] = useState({
    available: false,
    enabled: false,
    loading: true,
    saving: false,
  });

  const role = normalizeRole(user?.role);
  const navItems = useMemo(() => {
    const items = navByRole[role] || [];

    if (role !== "CO_ADMIN") return items;

    const restrictedVisibilityRoutes = new Set([
      "/permissions",
      "/product-display",
      "/open-products",
      "/on-hold",
    ]);

    return items.filter((item) => {
      if (restrictedVisibilityRoutes.has(item.to) && !canManageProductVisibility(user)) return false;
      if (item.to === "/warehouse-billing" && !canAccessWarehouseBilling(user)) return false;
      return true;
    });
  }, [role, user]);
  const unreadCount = notifications.filter((item) => !item.read).length;

  const preventNumberWheelChange = (event) => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.type === "number") {
      input.blur();
    }
  };

  const pageTitle = useMemo(() => {
    if (location.pathname === "/chat") {
      return ["ADMIN", "CO_ADMIN"].includes(role) ? "Messages" : "Chat with Admin";
    }
    return (
      navItems.find((item) => item.to === location.pathname)?.label ||
      "Dashboard"
    );
  }, [location.pathname, navItems, role]);
  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    setNotificationsOpen(false);

    if (!token || !user?.id) {
      setNotifications([]);
      return;
    }

    let cancelled = false;

    api
      .getNotifications(token)
      .then((result) => {
        const serverNotifications = result.data || [];
        const legacyNotifications = readLegacyNotifications(user.id);

        if (!legacyNotifications.length) {
          if (!cancelled) setNotifications(serverNotifications);
          return;
        }

        // Legacy notifications are already stored in this browser. Display
        // them alongside server notifications instead of POSTing every old
        // item during each application load. The old migration generated
        // hundreds of requests and competed with the dashboard's data calls.
        const seenKeys = new Set();
        const merged = [...serverNotifications, ...legacyNotifications]
          .filter((item) => {
            if (!item) return false;
            const key = item.unique_key || item.id;
            if (seenKeys.has(key)) return false;
            seenKeys.add(key);
            return true;
          })
          .slice(0, 50);

        if (!cancelled) setNotifications(merged);
      })
      .catch(() => {
        if (!cancelled) setNotifications([]);
      });

    return () => {
      cancelled = true;
    };
  }, [token, user?.id]);

  useEffect(() => {
    if (!token || !user?.id) {
      setPresenceSettings({ available: false, enabled: false, loading: false, saving: false });
      return undefined;
    }
    let cancelled = false;
    api
      .getMyChatPresence(token)
      .then((result) => {
        if (cancelled) return;
        setPresenceSettings({
          available: Boolean(result.data?.available),
          enabled: Boolean(result.data?.active_status_enabled),
          loading: false,
          saving: false,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setPresenceSettings({ available: false, enabled: false, loading: false, saving: false });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, user?.id]);

  useEffect(() => {
    if (!token || !user?.id || !presenceSettings.available || !presenceSettings.enabled) {
      return undefined;
    }
    let stopped = false;
    let sending = false;
    const heartbeat = async () => {
      if (stopped || sending || document.visibilityState === "hidden") return;
      sending = true;
      try {
        await api.sendChatPresenceHeartbeat(token);
      } catch {
        // Presence is optional and should never interrupt normal application work.
      } finally {
        sending = false;
      }
    };
    heartbeat();
    const interval = window.setInterval(heartbeat, 45000);
    document.addEventListener("visibilitychange", heartbeat);
    window.addEventListener("focus", heartbeat);
    return () => {
      stopped = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", heartbeat);
      window.removeEventListener("focus", heartbeat);
    };
  }, [presenceSettings.available, presenceSettings.enabled, token, user?.id]);

  const toggleActiveStatus = async () => {
    if (!presenceSettings.available || presenceSettings.saving) return;
    const enabled = !presenceSettings.enabled;
    setPresenceSettings((current) => ({ ...current, enabled, saving: true }));
    try {
      const result = await api.updateMyChatPresence(enabled, token);
      setPresenceSettings({
        available: Boolean(result.data?.available),
        enabled: Boolean(result.data?.active_status_enabled),
        loading: false,
        saving: false,
      });
    } catch {
      setPresenceSettings((current) => ({ ...current, enabled: !enabled, saving: false }));
    }
  };

  useEffect(() => {
    if (!token || !user?.id) {
      setChatUnreadCount(0);
      return undefined;
    }

    let cancelled = false;
    let loading = false;
    const refreshUnread = async () => {
      if (loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const result = await api.getChatUnreadCount(token);
        if (!cancelled) setChatUnreadCount(Number(result.data?.unread_count || 0));
      } catch {
        // The chat page shows actionable errors; a badge refresh should stay quiet.
      } finally {
        loading = false;
      }
    };

    const handleRefresh = () => refreshUnread();
    refreshUnread();
    const interval = window.setInterval(refreshUnread, 15000);
    window.addEventListener("nepcha:chat-unread-changed", handleRefresh);
    document.addEventListener("visibilitychange", handleRefresh);

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("nepcha:chat-unread-changed", handleRefresh);
      document.removeEventListener("visibilitychange", handleRefresh);
    };
  }, [token, user?.id]);

  const addNotification = useCallback(
    (notification) => {
      const localNotification = {
        id: notification.unique_key || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        unique_key: notification.unique_key,
        title: notification.title,
        message: notification.message,
        tone: notification.tone || "info",
        createdAt: new Date().toISOString(),
        read: false,
      };

      setNotifications((current) => {
        const deduped = current.filter(
          (item) =>
            item.unique_key !== localNotification.unique_key &&
            item.id !== localNotification.id
        );
        return [localNotification, ...deduped].slice(0, 20);
      });

      if (token && notification.unique_key) {
        api
          .createNotification(notification, token)
          .then((result) => {
            const savedNotification = result.data;
            if (!savedNotification) return;

            setNotifications((current) => {
              const deduped = current.filter(
                (item) =>
                  item.unique_key !== savedNotification.unique_key &&
                  item.id !== localNotification.id
              );
              return [savedNotification, ...deduped].slice(0, 20);
            });
          })
          .catch(() => {});
      }
    },
    [token]
  );

  const markNotificationsRead = useCallback(() => {
    setNotifications((current) => {
      const next = current.map((item) => ({ ...item, read: true }));
      return next;
    });

    if (token) {
      api.markNotificationsRead(token).catch(() => {});
    }
  }, [token]);

  const UserCard = () => (
    <div className="relative mt-4 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold">{user?.name}</p>
          <p className="truncate text-sm text-slate-500">{user?.email}</p>
          <span className="mt-2 inline-block rounded-full bg-indigo-100 px-2.5 py-1 text-xs text-indigo-700">
            {user?.role}
          </span>
          <p className="mt-2 text-xs font-medium text-slate-500">
            {countryNames[user?.country_code] || user?.country_code || "Nepal"}
          </p>
          <button
            type="button"
            onClick={toggleActiveStatus}
            disabled={!presenceSettings.available || presenceSettings.loading || presenceSettings.saving}
            className="mt-2 inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-600 transition hover:border-indigo-200 hover:text-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            title={presenceSettings.enabled ? "Turn off active status" : "Turn on active status"}
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                presenceSettings.enabled ? "bg-emerald-500" : "bg-slate-300"
              }`}
            />
            {presenceSettings.loading
              ? "Checking status…"
              : presenceSettings.saving
                ? "Saving…"
                : presenceSettings.enabled
                  ? "Active status on"
                  : presenceSettings.available
                    ? "Active status off"
                    : "Active status unavailable"}
          </button>
        </div>

        <button
          type="button"
          className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm transition hover:bg-indigo-50 hover:text-indigo-700"
          onClick={() => setNotificationsOpen((open) => !open)}
          aria-label="Notifications"
        >
          <Icon name="bell" className="h-4 w-4" />
          {unreadCount ? (
            <span className="absolute -right-1 -top-1 flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold text-white">
              {unreadCount > 9 ? "9+" : unreadCount}
            </span>
          ) : null}
        </button>
      </div>

      {notificationsOpen ? (
        <div className="absolute left-0 right-0 top-[calc(100%+0.5rem)] z-50 overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <p className="text-sm font-semibold text-slate-900">Notifications</p>
            <button
              type="button"
              className="text-xs font-medium text-indigo-600 hover:text-indigo-800 disabled:text-slate-300"
              disabled={!unreadCount}
              onClick={markNotificationsRead}
            >
              Mark as read
            </button>
          </div>
          <div className="max-h-72 overflow-y-auto">
            {notifications.length ? (
              notifications.map((notification) => (
                <div
                  key={notification.id}
                  className={`border-b border-slate-100 px-4 py-3 last:border-b-0 ${
                    notification.read ? "bg-white" : "bg-indigo-50/70"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-semibold text-yellow-600">
                      {notification.title}
                    </p>
                    {notification.createdAt && (
                      <span className="shrink-0 text-[10px] text-red-700 mt-0.5">
                        {formatNotificationTime(notification.createdAt)}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-5 text-slate-500">
                    {notification.message}
                  </p>
                </div>
              ))
            ) : (
              <div className="px-4 py-6 text-center text-sm text-slate-500">
                No notifications yet.
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );

  const NavList = () => (
    <>
      {navItems.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          onClick={() => setMobileNavOpen(false)}
          className={({ isActive }) =>
            `flex items-center justify-between rounded-xl px-3.5 py-3 text-sm font-medium transition ${
              isActive
                ? "bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-100"
                : "text-slate-600 hover:bg-slate-50 hover:text-slate-950"
            }`
          }
        >
          <span className="flex items-center gap-3">
            <Icon name={item.icon} className="h-4 w-4" />
            {item.label}
          </span>
        </NavLink>
      ))}
    </>
  );

  return (
    <div
      className="min-h-screen overflow-x-hidden bg-transparent text-slate-900 lg:h-screen lg:overflow-hidden"
      onWheelCapture={preventNumberWheelChange}
    >
      <NotificationWatcher user={user} token={token} onNotify={addNotification} />
      {location.pathname !== "/chat" ? (
        <ChatWidget user={user} token={token} unreadCount={chatUnreadCount} />
      ) : null}
      <div
        className="mx-auto flex min-h-screen w-full max-w-none gap-3 px-2 py-3 sm:px-3 lg:h-screen lg:min-h-0 lg:items-stretch lg:gap-4 lg:px-3 lg:py-4 min-[2200px]:max-w-[2100px]"
      >

        {/* MOBILE OVERLAY */}
        {mobileNavOpen && (
          <div
            className="fixed inset-0 z-40 bg-slate-950/40 backdrop-blur-sm transition-opacity lg:hidden"
            onClick={() => setMobileNavOpen(false)}
          />
        )}

        {/* MOBILE SIDEBAR */}
        <aside
          className={`fixed inset-y-0 left-0 z-50 w-[88vw] max-w-sm transform border-r border-slate-200 bg-white p-4 shadow-2xl transition-transform duration-300 ease-out lg:hidden ${
            mobileNavOpen ? "translate-x-0" : "-translate-x-full"
          }`}
          aria-hidden={!mobileNavOpen}
        >
          <div className="flex h-full flex-col">

            {/* HEADER */}
            <div className="flex items-center justify-between rounded-2xl bg-slate-950 px-5 py-5 text-white">
              <h1 className="text-lg font-bold uppercase tracking-[0.18em]">
                Store Management
              </h1>
              <button
                type="button"
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-white/10 text-white transition hover:bg-white/20"
                onClick={() => setMobileNavOpen(false)}
                aria-label="Close menu"
              >
                <Icon name="close" className="h-5 w-5" />
              </button>
            </div>

            {/* USER */}
            <UserCard />

            {/* NAV */}
            <nav className="app-sidebar-scroll mt-4 flex-1 space-y-2 overflow-y-auto">
              <NavList />
            </nav>

            {/* LOGOUT */}
            <Button
              className="hover:bg-black hover:text-white mt-4"
              variant="secondary"
              icon="logout"
              onClick={logout}
            >
              Logout
            </Button>
          </div>
        </aside>

        {/* DESKTOP SIDEBAR */}
        <aside
          className="hidden w-72 shrink-0 lg:block lg:h-full lg:min-h-0"
        >
          <div className="flex h-full min-h-0 flex-col space-y-4 overflow-hidden rounded-2xl border border-slate-200 bg-white p-4">
            {/* USER CARD */}
            <UserCard />

            {/* NAV */}
            <nav className="app-sidebar-scroll min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
              <NavList />
            </nav>

            {/* LOGOUT */}
            <Button
              variant="secondary"
              className="w-full hover:bg-black hover:text-white"
              icon="logout"
              onClick={logout}
            >
              Logout
            </Button>
          </div>
        </aside>

        {/* MAIN */}
        <main
          className="min-w-0 flex-1 space-y-4 py-1 lg:h-full lg:overflow-y-auto lg:pr-1"
        >

          {/* TOP BAR */}
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-3 py-3 sm:px-4 sm:py-4">
            <div className="min-w-0">
              <p className="text-xs text-slate-400">Workspace</p>
              <p className="truncate text-base font-semibold sm:text-lg">{pageTitle}</p>
            </div>

            <Button
              className="shrink-0 lg:hidden"
              icon="menu"
              onClick={() => setMobileNavOpen(true)}
            >
              Menu
            </Button>
          </div>

          {/* PAGE CONTENT */}
          {normalizeRole(user?.role) === "USER" && token && <BookingExpiryReminder key={user.id} token={token} />}
          <Outlet />
        </main>
      </div>
    </div>
  );
}
