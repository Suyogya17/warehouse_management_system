import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useToast } from "../context/ToastContext";
import { api } from "../services/api";
import { bookingErrorMessage } from "../utils/bookings";
import { itemsFromCart } from "../utils/orderCart";
import { announceDataRefresh } from "./useDataRefresh";

export function useReserveStock(token, setCart) {
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [reserving, setReserving] = useState(false);

  const reserveStock = async (cart) => {
    if (!token || reserving || !cart.length) return;
    setReserving(true);
    try {
      let remainingCart = [];
      try {
        await api.createBooking(itemsFromCart(cart), token);
      } catch (error) {
        const blockedItems = error.data?.blocked_items;
        if (error.data?.code !== "PRODUCT_NOT_BOOKABLE" || !Array.isArray(blockedItems) || !blockedItems.length) throw error;
        const blockedIds = new Set(blockedItems.map((item) => Number(item.finished_good_id)));
        remainingCart = cart.filter((item) => blockedIds.has(Number(item.finished_good_id)));
        const eligibleCart = cart.filter((item) => !blockedIds.has(Number(item.finished_good_id)));
        if (!remainingCart.length || !eligibleCart.length) throw error;

        const details = blockedItems.map((item) => item.message || item.product_name);
        const proceed = window.confirm([
          "These products require direct checkout and will stay in your cart.",
          details.join("\n"),
          `Reserve the other ${eligibleCart.length} ${eligibleCart.length === 1 ? "product" : "products"} for 48 hours?`,
        ].join("\n\n"));
        if (!proceed) return;
        await api.createBooking(itemsFromCart(eligibleCart), token);
      }

      setCart(remainingCart);
      if (remainingCart.length) localStorage.setItem("userCart", JSON.stringify(remainingCart));
      else localStorage.removeItem("userCart");
      announceDataRefresh("bookings");
      showToast({
        title: "Stock reserved",
        message: remainingCart.length
          ? "Your booking is held for 48 hours. Products that require direct checkout are still in your cart."
          : "Your booking is held for 48 hours.",
        tone: "success",
      });
      navigate("/my-bookings");
    } catch (error) {
      showToast({ title: "Could not reserve stock", message: bookingErrorMessage(error), tone: "error" });
    } finally {
      setReserving(false);
    }
  };

  return { reserveStock, reserving };
}
