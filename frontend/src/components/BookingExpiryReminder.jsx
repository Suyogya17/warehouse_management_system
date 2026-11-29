import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../services/api";
import { useDataRefresh } from "../hooks/useDataRefresh";
import { formatBookingExpiry } from "../utils/bookings";

export default function BookingExpiryReminder({ token }) {
  const [booking, setBooking] = useState(null);
  const refresh = useCallback(async () => {
    try {
      const result = await api.getCurrentBooking(token);
      setBooking(result.data || null);
    } catch {
      setBooking(null);
    }
  }, [token]);

  useDataRefresh(refresh);
  useEffect(() => {
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 120000);
    return () => clearInterval(timer);
  }, [refresh]);

  const remaining = booking && Date.parse(booking.expires_at) - Date.now();
  if (!(remaining > 0 && remaining <= 3 * 60 * 60 * 1000)) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <p>Booking #{booking.id} expires {formatBookingExpiry(booking.expires_at)}.</p>
      <Link className="font-semibold underline" to="/my-bookings">Open booking</Link>
    </div>
  );
}
