import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import Select from "react-select";
import Button from "../components/Button";
import DataTable from "../components/DataTable";
import { Field, TextInput } from "../components/Field";
import PageHeader from "../components/PageHeader";
import SectionCard from "../components/SectionCard";
import StatusBadge from "../components/StatusBadge";
import { useAuth } from "../context/AuthContext";
import { announceDataRefresh } from "../hooks/useDataRefresh";
import { api } from "../services/api";
import { bookingErrorMessage, bookingProductLabel, formatBookingExpiry, getBookingStatus } from "../utils/bookings";
import { formatNumber } from "../utils/format";

const tone = { ACTIVE: "success", EXPIRED: "neutral", CONVERTED: "info", CANCELLED: "danger" };
const stage = { ACTIVE: "Active", EXPIRED: "Expired", CONVERTED: "Order placed", CANCELLED: "Cancelled" };
const bookingStatusFilters = [
  { value: "ALL", label: "All bookings" },
  { value: "ACTIVE", label: stage.ACTIVE },
  { value: "CONVERTED", label: stage.CONVERTED },
  { value: "EXPIRED", label: stage.EXPIRED },
  { value: "CANCELLED", label: stage.CANCELLED },
];
const staffStatusFilters = [
  ...bookingStatusFilters,
  { value: "EXTENSION_REQUESTS", label: "Extension requests" },
];

const extensionMessages = {
  REQUESTED: "Extension requested. The current expiry stays in effect while you wait.",
  APPROVED: "24-hour extension approved.",
  DECLINED: "Extension declined. The original expiry still applies.",
};
const extensionStatus = { REQUESTED: "Pending", APPROVED: "Approved", DECLINED: "Declined" };
const needsExtensionDecision = (booking) => booking.status === "ACTIVE" && booking.extension_status === "REQUESTED";
const extensionLabel = (booking) => {
  if (booking.extension_status === "REQUESTED" && !needsExtensionDecision(booking)) return "Request closed";
  return extensionStatus[booking.extension_status];
};
const matchesBookingFilter = (booking, filter) => {
  if (filter === "ALL") return true;
  if (filter === "EXTENSION_REQUESTS") return needsExtensionDecision(booking);
  return booking.status === filter;
};

const cartonSize = (product) => Number(product.inner_boxes_per_outer_box || 0);
const lineQuantity = (line) => {
  const size = cartonSize(line);
  return `${formatNumber(line.qty_pairs)} pairs${size > 0 ? ` · ${formatNumber(Number(line.qty_pairs) / size)} CTN` : ""}`;
};

function BookingItems({ items }) {
  return (
    <ul className="divide-y divide-slate-100">
      {items.map((item) => (
        <li key={item.finished_good_id} className="flex flex-wrap justify-between gap-1 px-1 py-2.5 text-sm">
          <span className="font-medium text-slate-900">{bookingProductLabel(item)}</span>
          <span className="tabular-nums text-slate-600">{lineQuantity(item)}</span>
        </li>
      ))}
    </ul>
  );
}

const orderReferences = (booking) => [
  booking.source_order_id && `Converted from order #${booking.source_order_id}`,
  booking.converted_order_id && `Order #${booking.converted_order_id}`,
].filter(Boolean);

const bookingItemsText = (booking) => booking.items
  .map((item) => `FG #${item.finished_good_id} · ${bookingProductLabel(item)} · ${lineQuantity(item)}`)
  .join("\n");

const bookingTotals = (booking) => booking.items.reduce((total, item) => {
  const size = cartonSize(item);
  const pairs = Number(item.qty_pairs);
  return { pairs: total.pairs + pairs, cartons: total.cartons + (size > 0 ? pairs / size : 0) };
}, { pairs: 0, cartons: 0 });

function BookingHistoryTable({ bookings, loading, loadError, staff, renderActions }) {
  const [statusFilter, setStatusFilter] = useState("ALL");
  const rows = useMemo(
    () => bookings.filter((booking) => matchesBookingFilter(booking, statusFilter)),
    [bookings, statusFilter]
  );
  const filters = staff ? staffStatusFilters : bookingStatusFilters;
  const actionsColumn = {
    key: "actions",
    label: "Actions",
    minWidth: staff ? 150 : undefined,
    searchable: false,
    exportValue: () => "",
    render: (booking) => renderActions(booking) || <span aria-label="No actions available">—</span>,
  };

  return (
    <SectionCard title="Booking history" subtitle={staff ? "Search by customer, booking, product, or linked order." : "Search your bookings or filter by status."} icon="orders">
      {loading && !bookings.length ? (
        <p role="status" className="py-10 text-center text-slate-500">Loading bookings…</p>
      ) : !loadError || bookings.length > 0 ? (
        <>
          <div className="flex flex-wrap gap-2 px-4 py-4">
            {filters.map(({ value, label }) => {
              const count = bookings.filter((booking) => matchesBookingFilter(booking, value)).length;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={statusFilter === value}
                  onClick={() => setStatusFilter(value)}
                  className={`rounded-full border px-3 py-1.5 text-xs font-bold transition ${statusFilter === value
                    ? "border-indigo-600 bg-indigo-600 text-white"
                    : "border-slate-200 bg-white text-slate-600 hover:border-indigo-300 hover:text-indigo-700"}`}
                >
                  {label} ({count})
                </button>
              );
            })}
          </div>
          <DataTable
            columns={[
              {
                key: "id",
                label: "Booking ID",
                render: (booking) => `#${booking.id}`,
                searchValue: (booking) => `#${booking.id}`,
              },
              ...(staff ? [{ key: "customer_name", label: "Customer", minWidth: 150 }] : []),
              {
                key: "status",
                label: "Status",
                render: (booking) => (
                  <div className="space-y-1">
                    <StatusBadge tone={tone[booking.status]}>{stage[booking.status]}</StatusBadge>
                    {!staff && booking.status === "ACTIVE" && extensionMessages[booking.extension_status] && (
                      <p className="text-xs leading-5 text-slate-600">{extensionMessages[booking.extension_status]}</p>
                    )}
                  </div>
                ),
                exportValue: (booking) => stage[booking.status],
              },
              ...(!staff ? [actionsColumn] : []),
              {
                key: "items",
                label: "Items",
                minWidth: staff ? 190 : undefined,
                render: (booking) => <BookingItems items={booking.items} />,
                exportValue: bookingItemsText,
              },
              {
                key: "quantity",
                label: "Quantity",
                render: (booking) => {
                  const { pairs, cartons } = bookingTotals(booking);
                  return (
                    <div className="min-w-[95px] rounded-lg bg-indigo-50 px-2.5 py-2 text-xs">
                      <p className="font-bold text-indigo-900">{formatNumber(cartons)} CTN</p>
                      <p className="text-indigo-700">{formatNumber(pairs)} pairs</p>
                    </div>
                  );
                },
                exportValue: (booking) => {
                  const { pairs, cartons } = bookingTotals(booking);
                  return `${formatNumber(cartons)} CTN / ${formatNumber(pairs)} pairs`;
                },
              },
              {
                key: "created_at",
                label: "Created",
                render: (booking) => formatBookingExpiry(booking.created_at),
                exportValue: (booking) => formatBookingExpiry(booking.created_at),
              },
              {
                key: "expires_at",
                label: "Expiry",
                render: (booking) => formatBookingExpiry(booking.expires_at),
                exportValue: (booking) => formatBookingExpiry(booking.expires_at),
              },
              {
                key: "orders",
                label: "Related orders",
                render: (booking) => orderReferences(booking).join(" · ") || "—",
                exportValue: (booking) => orderReferences(booking).join(" · "),
              },
              ...(staff ? [{
                key: "extension_status",
                label: "Extension",
                render: (booking) => {
                  const label = extensionLabel(booking);
                  if (!label) return "—";
                  return (
                    <div className="space-y-1">
                      <span className="font-semibold">{label}</span>
                      {booking.extension_reason && <p className="whitespace-pre-wrap text-xs text-slate-600">{booking.extension_reason}</p>}
                    </div>
                  );
                },
                exportValue: (booking) => [extensionLabel(booking), booking.extension_reason].filter(Boolean).join(" · "),
              }, actionsColumn] : []),
            ]}
            rows={rows}
            emptyTitle={bookings.length ? "No bookings with this status" : "No bookings yet"}
            emptyDescription={bookings.length ? "Choose another status to see more bookings." : staff ? "Customer bookings will appear here." : (
              <>Add products from <Link className="font-semibold text-indigo-700 underline" to="/finished-goods">Our Products</Link>, then choose Reserve stock next to Cart.</>
            )}
            exportFilename={staff ? "stock-bookings" : "my-bookings"}
            responsiveScroll
            wrapCells
            minTableWidth={staff ? 1380 : 1120}
          />
        </>
      ) : null}
    </SectionCard>
  );
}

export default function OrderBookingsPage({ admin = false }) {
  const { token, user } = useAuth();
  const canDelete = admin && user?.role === "ADMIN";
  const [bookings, setBookings] = useState([]);
  const [policy, setPolicy] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [options, setOptions] = useState([]);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [requestingId, setRequestingId] = useState(null);
  const [reason, setReason] = useState("");
  const [now, setNow] = useState(Date.now);
  const editorHeading = useRef(null);
  const extensionHeading = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const response = await api.getBookings(token, admin);
      setPolicy(response.policy || null);
      setBookings(response.data || []);
      setNow(Date.now());
    } catch (error) {
      setLoadError(bookingErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [admin, token]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const nextExpiry = bookings.reduce((next, booking) => {
      const expiry = Date.parse(booking.expires_at);
      return booking.status === "ACTIVE" && expiry > now ? Math.min(next, expiry) : next;
    }, Infinity);
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.max(1, Math.min(2_147_483_647, nextExpiry - Date.now()));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [bookings, now]);
  const editorId = editor?.id;
  useEffect(() => { editorHeading.current?.focus(); }, [editorId]);
  useEffect(() => { extensionHeading.current?.focus(); }, [requestingId]);

  const runAction = async (operation, onSuccess) => {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try {
      await operation();
      onSuccess?.();
      announceDataRefresh("bookings");
      await load();
    } catch (error) {
      setActionError(bookingErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const openEditor = async (booking) => {
    setActionError("");
    setOptions([]);
    setEditor({ id: booking.id, version: booking.version, items: booking.items.map((item) => ({ ...item })) });
    setLoadingOptions(true);
    try {
      const response = await api.getAvailability(token, { booking_view: 1 });
      setOptions((response.data || []).filter((product) => Number(product.display_stock || 0) > 0));
    } catch (error) {
      setActionError(bookingErrorMessage(error));
    } finally {
      setLoadingOptions(false);
    }
  };

  const addProduct = ({ product }) => {
    const size = cartonSize(product);
    const available = Math.floor(Number(product.display_stock));
    const qty = size > 0 && size <= available && Number.isInteger(size) ? size : 1;
    setEditor((current) => ({
      ...current,
      items: [...current.items, { ...product, finished_good_id: product.id, qty_pairs: qty }],
    }));
  };

  const save = (event) => {
    event.preventDefault();
    const { id, version, items } = editor;
    runAction(
      () => api.updateBooking(id, version, items.map(({ finished_good_id, qty_pairs }) => ({
        finished_good_id,
        qty_ordered: Number(qty_pairs),
      })), token),
      () => setEditor(null)
    );
  };

  const displayedBookings = useMemo(
    () => bookings.map((booking) => ({ ...booking, status: getBookingStatus(booking, now) })),
    [bookings, now]
  );
  const active = displayedBookings.find((booking) => booking.status === "ACTIVE");

  const renderCustomerActions = (booking) => {
    if (booking.status !== "ACTIVE") return null;
    return (
      <div className="grid justify-items-start gap-1.5">
        <Link to={`/order-customer?booking=${booking.id}`} className="inline-flex min-h-9 items-center rounded-xl bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-700">Place order</Link>
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => openEditor(booking)}>Edit booking</Button>
        {booking.extension_status === "NONE" && (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => { setRequestingId(booking.id); setReason(""); }}>
            Request 24 more hours
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => {
          if (window.confirm("Cancel this booking and release all reserved stock?")) {
            runAction(() => api.cancelBooking(booking.id, token), () => { setEditor(null); setRequestingId(null); });
          }
        }}>Cancel booking</Button>
      </div>
    );
  };

  const renderStaffActions = (booking) => {
    if (needsExtensionDecision(booking)) {
      return (
        <div className="grid justify-items-start gap-1.5">
          <Button size="sm" disabled={busy} onClick={() => runAction(() => api.decideBookingExtension(booking.id, "APPROVED", token))}>Approve 24 hours</Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => runAction(() => api.decideBookingExtension(booking.id, "DECLINED", token))}>Decline</Button>
        </div>
      );
    }

    if (canDelete && booking.status === "CANCELLED") {
      return (
        <Button variant="danger" size="sm" disabled={busy} onClick={() => {
          if (window.confirm(`Delete cancelled booking #${booking.id}? It will be removed from the booking lists.`)) {
            runAction(
              () => api.deleteCancelledBooking(booking.id, token),
              () => setBookings((current) => current.filter((row) => row.id !== booking.id))
            );
          }
        }}>Delete booking</Button>
      );
    }
    return null;
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title={admin ? "Stock Bookings" : "My Bookings"}
        description={admin ? "Review stock held for customers and decide extension requests." : "Edit reserved quantities or turn a booking into an order before it expires."}
        icon="box"
        actions={<Button variant="secondary" icon="refresh" onClick={load} disabled={loading || busy}>Refresh</Button>}
      />
      {loadError && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{loadError}</p>}
      {actionError && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{actionError}</p>}

      {!admin && editor && active?.id === editor.id && (
        <form onSubmit={save} className="space-y-4 rounded-2xl border border-indigo-200 bg-white p-4 sm:p-5">
          <div>
            <h2 ref={editorHeading} tabIndex={-1} className="text-lg font-semibold text-slate-900">Edit booking #{editor.id}</h2>
            <p className="text-sm text-slate-600">Expires {formatBookingExpiry(active.expires_at)}. Quantities are entered in pairs.</p>
          </div>
          <Field label="Add a product">
            <Select
              aria-label="Add a product"
              isLoading={loadingOptions}
              isDisabled={busy || editor.items.length >= (policy?.max_products || 25)}
              value={null}
              options={options.filter((product) => !editor.items.some((item) => Number(item.finished_good_id) === Number(product.id)))
                .map((product) => ({ value: product.id, label: `${bookingProductLabel(product)} · ${formatNumber(product.display_stock)} pairs available`, product }))}
              onChange={addProduct}
              placeholder="Search by article, colour, or size"
            />
          </Field>
          <div className="divide-y divide-slate-100 border-y border-slate-100">
            {editor.items.map((item) => (
              <div key={item.finished_good_id} className="grid grid-cols-[minmax(0,1fr)_minmax(5rem,7rem)_auto] items-center gap-2 py-3 sm:gap-4">
                <div className="min-w-0">
                  <p className="break-words text-sm font-semibold text-slate-900">{bookingProductLabel(item)}</p>
                  {cartonSize(item) > 0 && <p className="text-xs text-slate-600">{formatNumber(Number(item.qty_pairs) / cartonSize(item))} CTN</p>}
                </div>
                <TextInput
                  aria-label={`Pairs for ${bookingProductLabel(item)}`}
                  type="number"
                  inputMode="numeric"
                  min="1"
                  step="1"
                  required
                  disabled={busy}
                  value={item.qty_pairs}
                  onChange={(event) => setEditor((current) => ({
                    ...current,
                    items: current.items.map((row) => row.finished_good_id === item.finished_good_id ? { ...row, qty_pairs: event.target.value } : row),
                  }))}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  icon="delete"
                  iconOnly
                  aria-label={`Remove ${bookingProductLabel(item)}`}
                  disabled={busy || editor.items.length <= 1}
                  onClick={() => setEditor((current) => ({
                    ...current,
                    items: current.items.filter((row) => row.finished_good_id !== item.finished_good_id),
                  }))}
                />
              </div>
            ))}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => { setEditor(null); setActionError(""); }}>Discard edits</Button>
            <Button type="submit" disabled={busy}>Save changes</Button>
          </div>
        </form>
      )}

      {!admin && active?.id === requestingId && active?.extension_status === "NONE" && (
        <form className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5" onSubmit={(event) => {
          event.preventDefault();
          runAction(() => api.requestBookingExtension(active.id, reason, token), () => setRequestingId(null));
        }}>
          <h2 ref={extensionHeading} tabIndex={-1} className="text-lg font-semibold text-slate-900">Request 24 more hours for booking #{active.id}</h2>
          <Field label="Reason for extending (optional)">
            <TextInput value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => setRequestingId(null)}>Close</Button>
            <Button type="submit" disabled={busy}>Send request</Button>
          </div>
        </form>
      )}
      <BookingHistoryTable
        bookings={displayedBookings}
        loading={loading}
        loadError={loadError}
        staff={admin}
        renderActions={admin ? renderStaffActions : renderCustomerActions}
      />
    </div>
  );
}
