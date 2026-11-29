import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Select from "react-select";
import Button from "../components/Button";
import { Field, TextInput } from "../components/Field";
import PageHeader from "../components/PageHeader";
import StatusBadge from "../components/StatusBadge";
import { useAuth } from "../context/AuthContext";
import { announceDataRefresh } from "../hooks/useDataRefresh";
import { api } from "../services/api";
import { bookingErrorMessage, bookingProductLabel, formatBookingExpiry, getBookingStatus } from "../utils/bookings";
import { formatNumber } from "../utils/format";

const tone = { ACTIVE: "success", EXPIRED: "neutral", CONVERTED: "info", CANCELLED: "danger" };
const stage = { ACTIVE: "Active", EXPIRED: "Expired", CONVERTED: "Order placed", CANCELLED: "Cancelled" };

const extensionMessages = {
  REQUESTED: "Extension requested. The current expiry stays in effect while you wait.",
  APPROVED: "24-hour extension approved.",
  DECLINED: "Extension declined. The original expiry still applies.",
};

const cartonSize = (product) => Number(product.inner_boxes_per_outer_box || 0);
const lineQuantity = (line) => {
  const size = cartonSize(line);
  return `${formatNumber(line.qty_pairs)} pairs${size > 0 ? ` · ${formatNumber(Number(line.qty_pairs) / size)} CTN` : ""}`;
};

function BookingItems({ items }) {
  return (
    <ul className="divide-y divide-slate-100 border-y border-slate-100 py-1">
      {items.map((item) => (
        <li key={item.finished_good_id} className="flex flex-wrap justify-between gap-1 px-1 py-2.5 text-sm">
          <span className="font-medium text-slate-900">{bookingProductLabel(item)}</span>
          <span className="tabular-nums text-slate-600">{lineQuantity(item)}</span>
        </li>
      ))}
    </ul>
  );
}

export default function OrderBookingsPage({ admin = false }) {
  const { token } = useAuth();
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
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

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

  const active = bookings.find((booking) => getBookingStatus(booking, now) === "ACTIVE");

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
            <h2 className="text-lg font-semibold text-slate-900">Edit booking #{editor.id}</h2>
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

      {loading && <p role="status" className="text-sm text-slate-600">Loading bookings…</p>}
      {!loading && !loadError && bookings.length === 0 && (
        <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center">
          <h2 className="font-semibold text-slate-900">No bookings yet</h2>
          {!admin && <p className="mt-2 text-sm text-slate-600">Add products from <Link className="font-semibold text-indigo-700 underline" to="/finished-goods">Our Products</Link>, then choose Reserve stock next to Cart.</p>}
        </div>
      )}
      <div className="space-y-3">
        {bookings.map((booking) => {
          const status = getBookingStatus(booking, now);
          const isActive = status === "ACTIVE";
          const pending = booking.extension_status === "REQUESTED";
          return (
            <article key={booking.id} className={`space-y-3 rounded-2xl border bg-white p-4 sm:p-5 ${isActive ? "border-indigo-200" : "border-slate-200"}`}>
              <header className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-semibold text-slate-900">Booking #{booking.id}{admin && ` · ${booking.customer_name}`}</h2>
                  {(isActive || status === "EXPIRED") && <p className="text-sm text-slate-600">{isActive ? "Expires" : "Expired"} {formatBookingExpiry(booking.expires_at)}</p>}
                </div>
                <StatusBadge tone={tone[status]}>{stage[status]}</StatusBadge>
              </header>
              {booking.source_order_id && <p className="text-sm text-slate-600">Converted from order #{booking.source_order_id}</p>}
              <BookingItems items={booking.items} />
              {booking.converted_order_id && <p className="text-sm text-slate-600">Order #{booking.converted_order_id}</p>}
              {isActive && booking.extension_status !== "NONE" && <p className="text-sm text-slate-700">{extensionMessages[booking.extension_status]}</p>}
              {admin && booking.extension_reason && <p className="whitespace-pre-wrap break-words text-sm text-slate-600">{booking.extension_reason}</p>}
              {!admin && isActive && (
                <div className="flex flex-wrap gap-2">
                  <Link to={`/order-customer?booking=${booking.id}`} className="inline-flex h-10 items-center rounded-xl bg-indigo-600 px-4 text-sm font-medium text-white hover:bg-indigo-700">Place order</Link>
                  <Button variant="secondary" disabled={busy} onClick={() => openEditor(booking)}>Edit booking</Button>
                  {booking.extension_status === "NONE" && (
                    <Button variant="secondary" disabled={busy} onClick={() => { setRequestingId(booking.id); setReason(""); }}>Request 24 more hours</Button>
                  )}
                  <Button variant="ghost" disabled={busy} onClick={() => {
                    if (window.confirm("Cancel this booking and release all reserved stock?")) {
                      runAction(() => api.cancelBooking(booking.id, token), () => { setEditor(null); setRequestingId(null); });
                    }
                  }}>Cancel booking</Button>
                </div>
              )}
              {!admin && isActive && requestingId === booking.id && booking.extension_status === "NONE" && (
                <form className="space-y-2 rounded-xl bg-slate-50 p-3" onSubmit={(event) => {
                  event.preventDefault();
                  runAction(() => api.requestBookingExtension(booking.id, reason, token), () => setRequestingId(null));
                }}>
                  <Field label="Reason for extending (optional)">
                    <TextInput value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
                  </Field>
                  <Button type="submit" size="sm" disabled={busy}>Send request</Button>
                  <Button variant="ghost" size="sm" onClick={() => setRequestingId(null)}>Close</Button>
                </form>
              )}
              {admin && isActive && pending && (
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy} onClick={() => runAction(() => api.decideBookingExtension(booking.id, "APPROVED", token))}>Approve 24 hours</Button>
                  <Button variant="secondary" disabled={busy} onClick={() => runAction(() => api.decideBookingExtension(booking.id, "DECLINED", token))}>Decline</Button>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
