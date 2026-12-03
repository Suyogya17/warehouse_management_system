import { useCallback, useEffect, useMemo, useState } from "react";  
import Button from "../components/Button";
import DataTable from "../components/DataTable";
import { Field, SelectInput, TextAreaInput, TextInput } from "../components/Field";
import PageHeader from "../components/PageHeader";
import SectionCard from "../components/SectionCard";
import StatCard from "../components/StatCard";
import StatusBadge from "../components/StatusBadge";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { announceDataRefresh, useDataRefresh } from "../hooks/useDataRefresh";
import { api } from "../services/api";
import { formatEnglishDate, formatNepaliDate, formatNumber, formatTime } from "../utils/format";
import { hasRole } from "../utils/roles";
import Select from "react-select";
import { Search } from "lucide-react";
import { useNavigate } from "react-router-dom";

const initialForm = {
  customer_name: "",
  customer_phone: "",
  customer_address: "",
  pan_number: "",
  transport_name: "",
  notes: "",
  items: [{ finished_good_id: "", carton_qty: 1, qty_ordered: 0 }],
};

const emptyOrderDateFilters = {
  date_from: "",
  date_to: "",
  bs_date_from: "",
  bs_date_to: "",
  fiscal_year: "",
};

const statusTone = {
  PENDING: "warning",
  CONFIRMED: "info",
  PACKED: "neutral",
  DELIVERED: "success",
  CANCELLED: "danger",
  BOOKED: "info",
  "PARTIALLY DELIVERED": "warning",
  "COMPLETED WITH SHORTAGE": "warning",
};

const PRINTABLE_DELIVERY_STATUSES = ["CONFIRMED", "PACKED", "DELIVERED"];
const ORDER_STATUS_FILTER_STORAGE_KEY = "admin-orders-status-filter";
const ORDER_STATUS_FILTER_VALUES = new Set([
  "ALL",
  "PENDING",
  "CONFIRMED",
  "PACKED",
  "DELIVERED",
  "CANCELLED",
  "BOOKED",
]);
const CANCELLATION_OPTIONS = [
  { value: "DUPLICATE_ORDER", label: "Duplicate order" },
  { value: "CUSTOMER_CHANGED_MIND", label: "Customer changed mind" },
  {
    value: "INCORRECT_PRODUCT_OR_QUANTITY",
    label: "Incorrect product or quantity",
  },
  { value: "INSUFFICIENT_STOCK", label: "Insufficient stock" },
  { value: "PRICING_ISSUE", label: "Pricing issue" },
  { value: "DELIVERY_ISSUE", label: "Delivery issue" },
  { value: "OTHER", label: "Other" },
];
const cancellationLabel = (value) =>
  CANCELLATION_OPTIONS.find((option) => option.value === value)?.label ||
  "Other";
const normalizePartyKey = (value) =>
  String(value || "").trim().toLowerCase().replace(/[\s._-]+/g, "");
const ORDER_CORRECTION_CO_ADMINS = new Set([
  "suyogya shrestha",
  "suyogya shresth",
  "hirdaya shrestha",
]);
const ORDER_CORRECTION_CO_ADMIN_EMAILS = new Set([
  "kingarna@nepcha.com",
]);

const canUseOrderCorrection = (user = {}) => {
  const role = String(user.role || "").toUpperCase();

  if (role === "ADMIN") return true;

  return (
    role === "CO_ADMIN" &&
    (ORDER_CORRECTION_CO_ADMINS.has(
      String(user.name || "").trim().replace(/\s+/g, " ").toLowerCase()
    ) ||
      ORDER_CORRECTION_CO_ADMIN_EMAILS.has(
        String(user.email || "").trim().toLowerCase()
      ))
  );
};

const getOrderItemSortLabel = (item = {}) =>
  [
    item.product_name || item.productName || item.article_code || item.articleCode || "",
    item.color || "",
  ]
    .filter(Boolean)
    .join(" ")
    .trim();

const sortOrderItemsByName = (items = []) =>
  [...items].sort((left, right) =>
    getOrderItemSortLabel(left).localeCompare(
      getOrderItemSortLabel(right),
      undefined,
      { numeric: true, sensitivity: "base" }
    )
  );

const ACTIVE_DN_ALLOCATION_STATUSES = new Set(["", "PLANNED", "DEDUCTED"]);
const INACTIVE_DN_STATUSES = new Set(["VOID", "REASSIGNED"]);

const isActiveDnItem = (item = {}) =>
  ACTIVE_DN_ALLOCATION_STATUSES.has(
    String(item.allocation_status || "").trim().toUpperCase()
  );

// Verification and partial delivery can leave several allocation records for
// one product in the same warehouse. Operational views should show one product
// line; the raw rows remain available from the order audit/history endpoints.
const getCurrentDnItems = (items = []) => {
  const consolidated = new Map();

  items.filter(isActiveDnItem).forEach((item) => {
    const key = String(item.order_item_id || item.finished_good_id || item.allocation_id);
    const existing = consolidated.get(key);
    if (existing) {
      existing.quantity += Number(item.quantity || 0);
      existing.allocation_ids.push(item.allocation_id);
      if (existing.allocation_status !== item.allocation_status) {
        existing.allocation_status = "MIXED";
      }
      return;
    }
    consolidated.set(key, {
      ...item,
      quantity: Number(item.quantity || 0),
      allocation_ids: [item.allocation_id].filter(Boolean),
    });
  });

  return sortOrderItemsByName([...consolidated.values()]);
};

const getDnStatusLabel = (fulfillment = {}) => {
  const status = String(fulfillment.status || "PLANNED").toUpperCase();
  if (status === "REASSIGNED") return "Reassigned — historical DN";
  if (status === "VOID") return "Void — historical DN";
  if (status === "DEDUCTED") return "Delivered";
  return status.replaceAll("_", " ");
};

const getAdminOrderProductLabel = (product = {}) =>
  `${product.article_code || product.name} · ${
    product.color || "No color"
  } · ${formatNumber(product.inner_boxes_per_outer_box || 0)} pairs/CTN${
    Number(product.is_visible) === 0 ? " · HIDDEN PRODUCT" : ""
  }`;

const formatWarehouseShortage = (shortage = {}) => {
  if (shortage.reason === "FRAGMENTED_WAREHOUSE_STOCK") {
    return `${shortage.product_name || "Product"}: ${formatNumber(
      shortage.warehouse_stock || 0
    )} pairs exist across warehouses, but they do not form the required ${formatNumber(
      shortage.pairs_per_carton || 0
    )}-pair complete carton in one warehouse`;
  }
  return `${shortage.product_name || "Product"}: requires ${formatNumber(
    shortage.ordered_qty ?? shortage.requested ?? 0
  )} pairs, ${formatNumber(
    shortage.warehouse_stock ?? shortage.available ?? 0
  )} pairs can currently be allocated`;
};

export default function OrdersPage() {
  const navigate = useNavigate();
  const [orderSearch, setOrderSearch] = useState("");
  const [stockSearch, setStockSearch] = useState("");
  const { token, user } = useAuth();
  const { showToast } = useToast();
  const canManageOrders = hasRole(user?.role, ["ADMIN", "CO_ADMIN"]);
  const canRestoreCancelledOrders = String(user?.role || "").toUpperCase() === "ADMIN";
  const canCorrectOrders = canUseOrderCorrection(user);
  const canCorrectWarehouseSource =
    String(user?.role || "").toUpperCase() === "ADMIN" || canCorrectOrders;
  const [orders, setOrders] = useState([]);
  const [orderPage, setOrderPage] = useState(1);
  const [orderPagination, setOrderPagination] = useState({
    page: 1,
    per_page: 50,
    total: 0,
    total_pages: 1,
  });
  const [debouncedOrderSearch, setDebouncedOrderSearch] = useState("");
  const [availability, setAvailability] = useState([]);
  const [warehouses, setWarehouses] = useState([]);
  const [form, setForm] = useState(initialForm);
  const [statusFilter, setStatusFilter] = useState(() => {
    if (typeof window === "undefined") return "ALL";
    const savedStatus = window.localStorage.getItem(
      ORDER_STATUS_FILTER_STORAGE_KEY
    );
    return ORDER_STATUS_FILTER_VALUES.has(savedStatus) ? savedStatus : "ALL";
  });
  const [dealerFilter, setDealerFilter] = useState(null);
  const [partyFilter, setPartyFilter] = useState(null);
  const [orderFilterOptions, setOrderFilterOptions] = useState({
    dealers: [],
    parties: [],
  });
  const [orderOverview, setOrderOverview] = useState({
    statuses: {},
    recent_transitions: [],
  });
  const [fiscalYears, setFiscalYears] = useState([]);
  const [orderDateFilters, setOrderDateFilters] = useState(emptyOrderDateFilters);
  const [appliedOrderDateFilters, setAppliedOrderDateFilters] = useState(
    emptyOrderDateFilters
  );
  const [correctionOrder, setCorrectionOrder] = useState(null);
  const [correctionWarehouse, setCorrectionWarehouse] = useState(null);
  const [correctionItems, setCorrectionItems] = useState([]);
  const [correctionReason, setCorrectionReason] = useState("");
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [cancelOrder, setCancelOrder] = useState(null);
  const [cancellationCode, setCancellationCode] = useState("DUPLICATE_ORDER");
  const [cancellationReason, setCancellationReason] = useState("");
  const [duplicateOfOrderId, setDuplicateOfOrderId] = useState("");
  const [savingCancellation, setSavingCancellation] = useState(false);
  const [expandedWarehouseOrders, setExpandedWarehouseOrders] = useState(
    () => new Set()
  );
  const [deliveringWarehouseKey, setDeliveringWarehouseKey] = useState("");
  const [verifyingWarehouseKey, setVerifyingWarehouseKey] = useState("");
  const [reversingWarehouseKey, setReversingWarehouseKey] = useState("");
  const [correctingDnOrderId, setCorrectingDnOrderId] = useState(null);
  const [verificationWarehouse, setVerificationWarehouse] = useState(null);
  const [verificationItems, setVerificationItems] = useState([]);
  const [suggestedTransportName, setSuggestedTransportName] = useState("");
  const [lockedOrderDetails, setLockedOrderDetails] = useState(null);
  const [lockedOrderHistory, setLockedOrderHistory] = useState([]);
  const [loadingLockedOrderHistory, setLoadingLockedOrderHistory] = useState(false);
  const [exportingDnOrderId, setExportingDnOrderId] = useState(null);
  const [restoringOrderId, setRestoringOrderId] = useState(null);
  const [convertingOrderId, setConvertingOrderId] = useState(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedOrderSearch(orderSearch.trim());
      setOrderPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [orderSearch]);

  useEffect(() => {
    window.localStorage.setItem(ORDER_STATUS_FILTER_STORAGE_KEY, statusFilter);
  }, [statusFilter]);

  const loadOrders = useCallback(async () => {
    const result = await api.getOrders(token, {
      page: orderPage,
      per_page: 50,
      search: debouncedOrderSearch,
      status: statusFilter === "ALL" ? undefined : statusFilter,
      created_by: dealerFilter?.value,
      customer_key: partyFilter?.value,
      ...appliedOrderDateFilters,
    });
    setOrders(result.data || []);
    setOrderPagination(
      result.pagination || {
        page: orderPage,
        per_page: 50,
        total: (result.data || []).length,
        total_pages: 1,
      }
    );
  }, [appliedOrderDateFilters, dealerFilter?.value, debouncedOrderSearch, orderPage, partyFilter?.value, statusFilter, token]);

  const applyOrderDateFilters = () => {
    const normalized = {
      ...orderDateFilters,
      fiscal_year: orderDateFilters.fiscal_year.trim().replace("-", "/"),
    };
    const bsDatePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (
      (normalized.bs_date_from && !bsDatePattern.test(normalized.bs_date_from)) ||
      (normalized.bs_date_to && !bsDatePattern.test(normalized.bs_date_to))
    ) {
      showToast({
        tone: "error",
        title: "Invalid Nepali date",
        message: "Enter Nepali dates as YYYY-MM-DD, for example 2083-04-27.",
      });
      return;
    }
    if (
      normalized.fiscal_year &&
      !/^\d{4}\/\d{2}$/.test(normalized.fiscal_year)
    ) {
      showToast({
        tone: "error",
        title: "Invalid fiscal year",
        message: "Enter the fiscal year as 2083/84.",
      });
      return;
    }
    if (normalized.date_from && normalized.date_to && normalized.date_from > normalized.date_to) {
      showToast({
        tone: "error",
        title: "Invalid English date range",
        message: "The From date cannot be after the To date.",
      });
      return;
    }
    if (
      normalized.bs_date_from &&
      normalized.bs_date_to &&
      normalized.bs_date_from > normalized.bs_date_to
    ) {
      showToast({
        tone: "error",
        title: "Invalid Nepali date range",
        message: "The BS From date cannot be after the BS To date.",
      });
      return;
    }
    setOrderDateFilters(normalized);
    setAppliedOrderDateFilters(normalized);
    setOrderPage(1);
  };

  const clearOrderDateFilters = () => {
    setOrderDateFilters(emptyOrderDateFilters);
    setAppliedOrderDateFilters(emptyOrderDateFilters);
    setOrderPage(1);
  };

  const clearAllOrderFilters = () => {
    setOrderSearch("");
    setDebouncedOrderSearch("");
    setDealerFilter(null);
    setPartyFilter(null);
    setStatusFilter("ALL");
    setOrderDateFilters(emptyOrderDateFilters);
    setAppliedOrderDateFilters(emptyOrderDateFilters);
    setOrderPage(1);
  };

  const loadReferenceData = useCallback(async () => {
    const [availabilityResult, warehouseResult, orderFiltersResult, overviewResult, fiscalYearsResult] = await Promise.all([
      api.getAvailability(token, {
        include_hidden: canManageOrders ? 1 : undefined,
      }),
      api.getWarehouses(token),
      api.getOrderFilters(token),
      canManageOrders
        ? api.getOrderOverview(token, appliedOrderDateFilters)
        : Promise.resolve({ data: { statuses: {}, recent_transitions: [] } }),
      api.getFiscalYears(token),
    ]);
    setAvailability(availabilityResult.data || []);
    setWarehouses(warehouseResult.data || []);
    setOrderFilterOptions(orderFiltersResult.data || { dealers: [], parties: [] });
    setOrderOverview(
      overviewResult.data || { statuses: {}, recent_transitions: [] }
    );
    setFiscalYears(fiscalYearsResult.data || []);
  }, [appliedOrderDateFilters, canManageOrders, token]);

  const load = useCallback(
    () => Promise.all([loadOrders(), loadReferenceData()]),
    [loadOrders, loadReferenceData]
  );

  useEffect(() => {
    loadOrders().catch(console.error);
  }, [loadOrders]);

  useEffect(() => {
    loadReferenceData().catch(console.error);
  }, [loadReferenceData]);

  useEffect(() => {
    if (orderPage > Number(orderPagination.total_pages || 1)) {
      setOrderPage(Number(orderPagination.total_pages || 1));
    }
  }, [orderPage, orderPagination.total_pages]);

  useDataRefresh(load, "orders");

  const availabilityById = useMemo(
    () => new Map(availability.map((item) => [String(item.id), item])),
    [availability]
  );

  const createOrderTotals = useMemo(
    () =>
      form.items.reduce(
        (totals, item) =>
          item.finished_good_id
            ? {
                cartons: totals.cartons + Number(item.carton_qty || 0),
                pairs: totals.pairs + Number(item.qty_ordered || 0),
              }
            : totals,
        { cartons: 0, pairs: 0 }
      ),
    [form.items]
  );

  const knownPartiesForCurrentUser = useMemo(() => {
    return (orderFilterOptions.parties || []).filter(
      (party) => String(party.dealer_id) === String(user?.id)
    );
  }, [orderFilterOptions.parties, user?.id]);

  const applyKnownPartySuggestion = useCallback(() => {
    const enteredKey = normalizePartyKey(form.customer_name);
    const knownParty = knownPartiesForCurrentUser.find(
      (party) => party.key === enteredKey
    );
    const transportSuggestion = String(knownParty?.transport_name || "").trim();

    setSuggestedTransportName(transportSuggestion);
    if (!knownParty) return;

    setForm((current) => ({
      ...current,
      customer_name: knownParty.name || current.customer_name,
      transport_name:
        !String(current.transport_name || "").trim() && transportSuggestion
          ? transportSuggestion
          : current.transport_name,
    }));
  }, [form.customer_name, knownPartiesForCurrentUser]);

  const totals = useMemo(
    () =>
      availability.reduce(
        (acc, item) => {
          acc.physical += Number(item.physical_stock || 0);
          acc.reserved += Number(item.reserved_qty || 0);
          acc.available += Number(item.available_qty || 0);
          return acc;
        },
        { physical: 0, reserved: 0, available: 0 }
      ),
    [availability]
  );

  const adminOrderStatusCards = useMemo(
    () =>
      [
        {
          status: "PENDING",
          label: "Pending approval",
          description: "Orders still waiting to be confirmed",
          tone: "border-amber-200 bg-amber-50 text-amber-950",
        },
        {
          status: "CONFIRMED",
          label: "Awaiting packing",
          description: "Confirmed orders left to pack",
          tone: "border-blue-200 bg-blue-50 text-blue-950",
        },
        {
          status: "PACKED",
          label: "Awaiting delivery",
          description: "Packed or partially delivered orders",
          tone: "border-violet-200 bg-violet-50 text-violet-950",
        },
        {
          status: "DELIVERED",
          label: "Completed",
          description: "Completed orders; pair totals show stock actually delivered",
          tone: "border-emerald-200 bg-emerald-50 text-emerald-950",
        },
        {
          status: "CANCELLED",
          label: "Cancelled",
          description: "Orders closed without completion",
          tone: "border-red-200 bg-red-50 text-red-950",
        },
      ].map((card) => ({
        ...card,
        label:
          card.status === "DELIVERED" &&
          appliedOrderDateFilters.fiscal_year &&
          orderOverview.statuses?.DELIVERED?.delivery_basis
            ? "Delivered in fiscal year"
            : card.label,
        description:
          card.status === "DELIVERED" &&
          appliedOrderDateFilters.fiscal_year &&
          orderOverview.statuses?.DELIVERED?.delivery_basis
            ? `Stock actually delivered during fiscal year ${appliedOrderDateFilters.fiscal_year}`
            : card.description,
        ...(orderOverview.statuses?.[card.status] || {
          orders: 0,
          cartons: 0,
          pairs: 0,
          ordered_cartons: 0,
          ordered_pairs: 0,
          already_delivered_cartons: 0,
          already_delivered_pairs: 0,
        }),
      })),
    [appliedOrderDateFilters.fiscal_year, orderOverview.statuses]
  );

  const updateOrderItemProduct = (index, productId) => {
    const selected = availabilityById.get(String(productId));
    setForm((current) => ({
      ...current,
      items: current.items.map((item, itemIndex) => {
        if (itemIndex !== index) return item;
        const cartons = Math.max(1, Number(item.carton_qty || 1));
        const pairsPerCarton = Number(selected?.inner_boxes_per_outer_box || 0);
        return {
          ...item,
          finished_good_id: productId,
          carton_qty: cartons,
          qty_ordered: pairsPerCarton > 0 ? cartons * pairsPerCarton : 0,
        };
      }),
    }));
  };

  const updateOrderItemCartons = (index, value) => {
    setForm((current) => ({
      ...current,
      items: current.items.map((item, itemIndex) => {
        if (itemIndex !== index) return item;
        const selected = availabilityById.get(String(item.finished_good_id));
        const pairsPerCarton = Number(selected?.inner_boxes_per_outer_box || 0);
        const cartons = value === "" ? "" : Math.max(1, Math.floor(Number(value) || 1));
        return {
          ...item,
          carton_qty: cartons,
          qty_ordered:
            cartons !== "" && pairsPerCarton > 0
              ? Number(cartons) * pairsPerCarton
              : 0,
        };
      }),
    }));
  };

  const submit = async (event) => {
    event.preventDefault();
    try {
      const invalidItem = form.items.find((item) => {
        const product = availabilityById.get(String(item.finished_good_id));
        return (
          !product ||
          Number(product.inner_boxes_per_outer_box || 0) <= 0 ||
          !Number.isInteger(Number(item.carton_qty)) ||
          Number(item.carton_qty) < 1
        );
      });
      if (invalidItem) {
        showToast({
          tone: "error",
          title: "Complete the product quantity",
          message: "Select a product with a valid pairs-per-CTN setting and enter at least 1 whole CTN.",
        });
        return;
      }
      const payload = {
        ...form,
        customer_name: form.customer_name.trim(),
        customer_phone: form.customer_phone.trim(),
        customer_address: form.customer_address.trim(),
        pan_number: form.pan_number.trim(),
        transport_name: form.transport_name.trim(),
        notes: form.notes.trim(),
        items: form.items.map((item) => ({
          finished_good_id: Number(item.finished_good_id),
          qty_ordered:
            Number(item.carton_qty) *
            Number(
              availabilityById.get(String(item.finished_good_id))
                ?.inner_boxes_per_outer_box || 0
            ),
        })),
      };
      try {
        await api.createOrder(payload, token);
      } catch (error) {
        if (
          error.status !== 409 ||
          error.data?.code !== "POTENTIAL_DUPLICATE_ORDER"
        ) {
          throw error;
        }
        const duplicate = error.data?.duplicates?.[0];
        const confirmed = window.confirm(
          [
            "Possible duplicate order detected.",
            duplicate
              ? `Order #${duplicate.id} for ${duplicate.customer_name} already has the same products and quantities.`
              : "A recent order already has the same customer, products and quantities.",
            duplicate?.created_by_name
              ? `Created by: ${duplicate.created_by_name}`
              : null,
            "Create another order anyway?",
          ]
            .filter(Boolean)
            .join("\n\n")
        );
        if (!confirmed) return;
        await api.createOrder({ ...payload, confirm_duplicate: true }, token);
      }
      setForm(initialForm);
      setSuggestedTransportName("");
      await load();
      announceDataRefresh("orders");
      showToast({ tone: "success", title: "Order reserved", message: "Available stock was refreshed." });
    } catch (error) {
      showToast({ tone: "error", title: "Order failed", message: error.message });
    }
  };

  const changeStatus = async (orderId, status, cancellation = {}) => {
    try {
      await api.updateOrderStatus(
        orderId,
        {
          status,
          ...(status === "CANCELLED" ? cancellation : {}),
        },
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({ tone: "success", title: "Order updated", message: `Order marked ${status.toLowerCase()}.` });
      return true;
    } catch (error) {
      showToast({ tone: "error", title: "Order update failed", message: error.message });
      return false;
    }
  };

  const checkWarehouseProducts = (order, fulfillment) => {
    const pendingItems = sortOrderItemsByName(
      (fulfillment.items || []).filter(
        (item) => item.allocation_status === "PLANNED"
      )
    );
    if (!pendingItems.length) {
      showToast({
        tone: "error",
        title: "Nothing pending",
        message: "This warehouse slip has no products waiting for delivery.",
      });
      return;
    }
    setVerificationWarehouse({ order, fulfillment });
    setVerificationItems(
      pendingItems.map((item) => {
        const planned = Number(item.quantity || 0);
        const savedStatus = ["DELIVER_LATER", "NOT_FOUND", "OUT_OF_STOCK"].includes(
          item.verification_status
        )
          ? item.verification_status
          : "DELIVER_LATER";
        let foundQuantity =
          item.verified_quantity === null || item.verified_quantity === undefined
            ? planned
            : Number(item.verified_quantity);
        // Repair an older inconsistent check where NOT_FOUND was saved while
        // the verified quantity still equalled the complete planned quantity.
        if (savedStatus === "NOT_FOUND" && foundQuantity >= planned) {
          foundQuantity = 0;
        }
        return {
          ...item,
          deliver_quantity: foundQuantity,
          remainder_action: savedStatus,
          target_warehouse_id: "",
          note: item.verification_note || "",
        };
      })
    );
  };

  const updateVerificationItem = (allocationId, key, value) => {
    setVerificationItems((current) =>
      current.map((item) =>
        Number(item.allocation_id) === Number(allocationId)
          ? {
              ...item,
              [key]: value,
              ...(key === "deliver_quantity" &&
              Number(value) >= Number(item.quantity || 0)
                ? {
                    remainder_action: "DELIVER_LATER",
                    target_warehouse_id: "",
                  }
                : {}),
            }
          : item
      )
    );
  };

  const selectVerificationAction = (allocationId, action) => {
    setVerificationItems((current) =>
      current.map((item) => {
        if (Number(item.allocation_id) !== Number(allocationId)) return item;

        const planned = Number(item.quantity || 0);
        const found = Number(item.deliver_quantity || 0);
        if (action === "ALL_FOUND") {
          return {
            ...item,
            deliver_quantity: planned,
            remainder_action: "DELIVER_LATER",
            target_warehouse_id: "",
          };
        }

        return {
          ...item,
          deliver_quantity: found >= planned ? 0 : found,
          remainder_action: action,
          target_warehouse_id:
            action === "FOUND_OTHER_WAREHOUSE"
              ? item.target_warehouse_id || ""
              : "",
        };
      })
    );
  };

  const submitWarehouseVerification = async (event) => {
    event.preventDefault();
    if (!verificationWarehouse) return;
    const { order, fulfillment } = verificationWarehouse;
    const invalidItem = verificationItems.find((item) => {
      const quantity = Number(item.deliver_quantity);
      return !Number.isFinite(quantity) || quantity < 0 || quantity > Number(item.quantity);
    });
    if (invalidItem) {
      showToast({
        tone: "error",
        title: "Invalid quantity",
        message: `Check the deliver-now quantity for ${invalidItem.product_name}.`,
      });
      return;
    }
    const invalidWarehouseMove = verificationItems.find(
      (item) =>
        item.remainder_action === "FOUND_OTHER_WAREHOUSE" &&
        Number(item.quantity || 0) - Number(item.deliver_quantity || 0) > 0.001 &&
        (!Number(item.target_warehouse_id) ||
          Number(item.target_warehouse_id) ===
            Number(verificationWarehouse.fulfillment.warehouse_id))
    );
    if (invalidWarehouseMove) {
      showToast({
        tone: "error",
        title: "Destination warehouse required",
        message: `Select where ${invalidWarehouseMove.product_name} was found.`,
      });
      return;
    }

    const warehouseKey = `${order.id}:${fulfillment.warehouse_id}`;
    setVerifyingWarehouseKey(warehouseKey);
    try {
      const result = await api.verifyOrderWarehouse(
        order.id,
        fulfillment.warehouse_id,
        verificationItems.map((item) => ({
          allocation_id: Number(item.allocation_id),
          deliver_quantity: Number(item.deliver_quantity),
          remainder_action: item.remainder_action,
          target_warehouse_id: Number(item.target_warehouse_id) || null,
          note: item.note.trim(),
        })),
        token
      );
      setVerificationWarehouse(null);
      setVerificationItems([]);
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Product check saved",
        message: result.message,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Product check failed",
        message: error.message,
      });
    } finally {
      setVerifyingWarehouseKey("");
    }
  };

  const deliverWarehouse = async (order, fulfillment) => {
    const pendingItems = (fulfillment.items || []).filter(
      (item) => item.allocation_status === "PLANNED"
    );
    if (!pendingItems.length) return;
    if (pendingItems.some((item) => !item.verified_at || item.verified_quantity === null)) {
      showToast({
        tone: "error",
        title: "Check products first",
        message: "Save the physical product check before delivery.",
      });
      return;
    }
    const readyPairs = pendingItems.reduce(
      (sum, item) => sum + Number(item.verified_quantity || 0),
      0
    );
    const outOfStockPairs = pendingItems.reduce(
      (sum, item) =>
        item.verification_status === "OUT_OF_STOCK"
          ? sum + Math.max(0, Number(item.quantity || 0) - Number(item.verified_quantity || 0))
          : sum,
      0
    );
    if (readyPairs <= 0 && outOfStockPairs <= 0) {
      showToast({
        tone: "error",
        title: "Nothing ready",
        message: "No product is ready to deliver or close as out of stock.",
      });
      return;
    }
    const confirmed = window.confirm(
      [
        readyPairs > 0
          ? `Deliver verified products from ${fulfillment.warehouse_slip_number}?`
          : `Close ${fulfillment.warehouse_slip_number} as out of stock?`,
        `${formatNumber(readyPairs)} pairs will be deducted from stock.`,
        outOfStockPairs > 0
          ? `${formatNumber(outOfStockPairs)} missing pairs will be closed as out of stock without stock deduction.`
          : null,
        "Products marked Deliver later or Not found will remain pending.",
      ].filter(Boolean).join("\n\n")
    );
    if (!confirmed) return;

    const warehouseKey = `${order.id}:${fulfillment.warehouse_id}`;
    setDeliveringWarehouseKey(warehouseKey);
    try {
      const result = await api.deliverOrderWarehouse(
        order.id,
        fulfillment.warehouse_id,
        pendingItems.map((item) => ({
          allocation_id: Number(item.allocation_id),
          deliver_quantity: Number(item.verified_quantity || 0),
          remainder_action: ["DELIVER_LATER", "NOT_FOUND", "OUT_OF_STOCK"].includes(item.verification_status)
            ? item.verification_status
            : "DELIVER_LATER",
          note: item.verification_note || "",
        })),
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Warehouse products delivered",
        message: result.message,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Warehouse delivery failed",
        message: error.message,
      });
    } finally {
      setDeliveringWarehouseKey("");
    }
  };

  const undoWarehouseDelivery = async (order, fulfillment) => {
    const deliveredPairs = Number(fulfillment.delivered_pairs || 0);
    const shortagePairs = Number(fulfillment.out_of_stock_pairs || 0);
    const reason = window.prompt(
      [
        `Undo delivery of ${fulfillment.warehouse_slip_number}?`,
        `${fulfillment.name}: ${formatNumber(deliveredPairs)} delivered pairs${shortagePairs > 0 ? ` / ${formatNumber(shortagePairs)} shortage pairs` : ""}`,
        deliveredPairs > 0
          ? "Delivered stock will be restored. Shortage quantities will be reopened without changing stock. The original movement remains in history with a reversal entry."
          : "Shortage quantities will be reopened without changing stock. The original shortage history remains recorded.",
        "If a warehouse bill already exists, correct or cancel it before continuing.",
        "Enter the correction reason:",
      ].join("\n\n")
    );
    if (reason === null) return;
    if (reason.trim().length < 3) {
      showToast({
        tone: "error",
        title: "Reason required",
        message: "Enter why this warehouse delivery must be reversed.",
      });
      return;
    }

    const warehouseKey = `${order.id}:${fulfillment.warehouse_id}`;
    setReversingWarehouseKey(warehouseKey);
    try {
      const result = await api.undoOrderWarehouseDelivery(
        order.id,
        fulfillment.warehouse_id,
        reason.trim(),
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Warehouse delivery reversed",
        message: result.message,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Could not reverse delivery",
        message: error.message,
      });
    } finally {
      setReversingWarehouseKey("");
    }
  };

  const toggleWarehouseSlips = (orderId) => {
    setExpandedWarehouseOrders((current) => {
      const next = new Set(current);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };

  const openCancellation = (order) => {
    setCancelOrder(order);
    setCancellationCode("DUPLICATE_ORDER");
    setCancellationReason("");
    setDuplicateOfOrderId("");
  };

  const submitCancellation = async (event) => {
    event.preventDefault();
    if (!cancelOrder) return;

    const reason =
      cancellationReason.trim() || cancellationLabel(cancellationCode);
    setSavingCancellation(true);
    try {
      const saved = await changeStatus(cancelOrder.id, "CANCELLED", {
        cancellation_code: cancellationCode,
        cancellation_reason: reason,
        ...(cancellationCode === "DUPLICATE_ORDER" &&
        Number(duplicateOfOrderId) > 0
          ? { duplicate_of_order_id: Number(duplicateOfOrderId) }
          : {}),
      });
      if (saved) setCancelOrder(null);
    } finally {
      setSavingCancellation(false);
    }
  };

  const assignDeliveryNote = async (order) => {
    try {
      const result = await api.assignOrderDeliveryNote(order.id, token);
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Delivery note assigned",
        message: result.message || `A delivery-note number was assigned to Order #${order.id}.`,
      });
    } catch (error) {
      showToast({ tone: "error", title: "Could not assign DN", message: error.message });
    }
  };

  const correctWarehouseDeliveryNotes = async (order) => {
    const reason = window.prompt(
      `Why are you correcting the warehouse DNs for Order #${order.id}?\n\nThis is allowed only before packing, printing, or delivery.`
    );
    if (reason === null) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      showToast({
        tone: "error",
        title: "Reason required",
        message: "Enter why these DN numbers need correction.",
      });
      return;
    }
    const existingNumbers = (order.warehouse_delivery_note_numbers || []).join(
      ", "
    );
    if (
      !window.confirm(
        `Correct ${existingNumbers || "these warehouse DNs"}?\n\nAny previously printed copies will become INVALID and must be destroyed or clearly marked invalid. This is allowed only before packing or delivery.`
      )
    ) {
      return;
    }

    setCorrectingDnOrderId(Number(order.id));
    try {
      const result = await api.correctOrderWarehouseDeliveryNotes(
        order.id,
        trimmedReason,
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Warehouse DNs corrected",
        message: result.message,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Could not correct DNs",
        message: error.message,
      });
    } finally {
      setCorrectingDnOrderId(null);
    }
  };

  const reopenPacking = async (order) => {
    const reason = window.prompt(
      `Why are you reopening packing for Order #${order.id}?\n\nThe existing delivery note number will remain unchanged.`
    );
    if (reason === null) return false;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      showToast({
        tone: "error",
        title: "Reason required",
        message: "Enter why this packed order needs to be corrected.",
      });
      return false;
    }

    try {
      const result = await api.reopenOrderPacking(order.id, trimmedReason, token);
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Packing reopened",
        message: result.message || `${order.delivery_note_number || "Delivery note"} was preserved. You can now correct CTN.`,
      });
      return true;
    } catch (error) {
      showToast({ tone: "error", title: "Could not reopen packing", message: error.message });
      return false;
    }
  };

  const undoConfirmation = async (order) => {
    const reason = window.prompt(
      `Why are you returning Order #${order.id} to pending?\n\nReserved stock will remain. ${order.delivery_note_number || "The assigned delivery note"} will be reclaimed only if it is the latest DN and has never been prepared, printed, packed, or delivered.`
    );
    if (reason === null) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      showToast({
        tone: "error",
        title: "Reason required",
        message: "Enter why this confirmed order must return to pending.",
      });
      return;
    }

    try {
      const result = await api.undoOrderConfirmation(
        order.id,
        trimmedReason,
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Confirmation undone",
        message:
          result.message ||
          `Order #${order.id} is pending and its reserved stock was preserved.`,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Could not undo confirmation",
        message: error.message,
      });
    }
  };

  const convertOrderToBooking = async (order) => {
    if (convertingOrderId !== null) return;
    if (!window.confirm(`Convert Order #${order.id} to a 48-hour booking for ${order.customer_name}? The customer can place it later from My Bookings.`)) return;

    setConvertingOrderId(Number(order.id));
    try {
      const { data } = await api.convertOrderToBooking(order.id, token);
      setOrders((current) => current.map((row) => row.id === order.id
        ? { ...row, status: data.status, stock_booking_id: data.booking_id }
        : row));
      showToast({
        tone: "success",
        title: "Order converted to booking",
        message: `Booking #${data.booking_id} is available in My Bookings for the customer.`,
      });
      announceDataRefresh("orders");
      await load().catch(console.error);
    } catch (error) {
      showToast({ tone: "error", title: "Could not convert order", message: error.message });
    } finally {
      setConvertingOrderId(null);
    }
  };

  const restoreCancelledOrder = async (order) => {
    const confirmed = window.confirm(
      `Restore cancelled Order #${order.id} to CONFIRMED?\n\nWarehouse stock will be checked again, reservations will be rebuilt, and the order must be packed and verified again before delivery.`
    );
    if (!confirmed) return;

    const reason = window.prompt(
      `Why is cancelled Order #${order.id} being restored?\n\nExample: Co-admin cancelled the confirmed order by mistake.`
    );
    if (reason === null) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      showToast({
        tone: "error",
        title: "Reason required",
        message: "Enter why this cancelled order must be restored.",
      });
      return;
    }

    setRestoringOrderId(Number(order.id));
    try {
      const result = await api.restoreCancelledOrder(
        order.id,
        trimmedReason,
        token
      );
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: "Order restored",
        message:
          result.message ||
          `Order #${order.id} is confirmed again. Pack and verify it before delivery.`,
      });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Could not restore order",
        message: error.message,
      });
    } finally {
      setRestoringOrderId(null);
    }
  };

  const openLockedOrderDetails = async (order) => {
    setLockedOrderDetails(order);
    setLockedOrderHistory([]);
    setLoadingLockedOrderHistory(true);
    try {
      const result = await api.getActivityLogs(token, {
        module: "orders",
        entity_id: order.id,
        page: 1,
        limit: 100,
      });
      setLockedOrderHistory(result.data || []);
    } catch (error) {
      showToast({
        tone: "error",
        title: "Order history unavailable",
        message: error.message || "Could not load this order's activity history.",
      });
    } finally {
      setLoadingLockedOrderHistory(false);
    }
  };

  const openCorrection = (order) => {
    setCorrectionOrder(order);
    setCorrectionWarehouse(null);
    setCorrectionReason("");
    setCorrectionItems((order.items || []).map((item) => ({
      finished_good_id: String(item.finished_good_id),
      carton_qty: Number(item.inner_boxes_per_outer_box) > 0
        ? Number(item.qty_ordered || 0) / Number(item.inner_boxes_per_outer_box)
        : "",
    })));
  };

  const openPackedWarehouseCorrection = (order, fulfillment) => {
    const pendingItems = (fulfillment.items || []).filter(
      (item) => item.allocation_status === "PLANNED"
    );
    if (!pendingItems.length) {
      showToast({
        tone: "error",
        title: "Nothing pending",
        message: "This warehouse DN has no pending products to correct.",
      });
      return;
    }

    setVerificationWarehouse(null);
    setVerificationItems([]);
    setCorrectionOrder(order);
    setCorrectionWarehouse(fulfillment);
    setCorrectionReason("");
    setCorrectionItems(
      pendingItems.map((item) => ({
        allocation_id: Number(item.allocation_id),
        finished_good_id: String(item.finished_good_id),
        product_name: item.product_name,
        article_code: item.article_code,
        color: item.color,
        pairs_per_carton: Number(item.pairs_per_carton || 0),
        pair_qty: Number(item.quantity || 0),
        carton_qty:
          Number(item.pairs_per_carton || 0) > 0
            ? Number(item.quantity || 0) / Number(item.pairs_per_carton)
            : "",
      }))
    );
  };

  const closeCorrection = () => {
    setCorrectionOrder(null);
    setCorrectionWarehouse(null);
    setCorrectionItems([]);
    setCorrectionReason("");
  };

  const saveCorrection = async (event) => {
    event.preventDefault();
    if (!correctionOrder) return;
    setSavingCorrection(true);
    try {
      const result = correctionWarehouse
        ? await api.correctPackedOrderWarehouseItems(
            correctionOrder.id,
            correctionWarehouse.warehouse_id,
            {
              warehouse_id: Number(correctionWarehouse.warehouse_id),
              correction_mode: "WAREHOUSE_DN_PAIRS",
              reason: correctionReason.trim(),
              items: correctionItems.map((item) => ({
                allocation_id: Number(item.allocation_id),
                carton_qty: Number(item.carton_qty),
                pair_quantity: Number(item.pair_qty),
              })),
            },
            token
          )
        : await api.correctOrderItems(
            correctionOrder.id,
            {
              reason: correctionReason.trim(),
              items: correctionItems.map((item) => ({
                finished_good_id: Number(item.finished_good_id),
                carton_qty: Number(item.carton_qty),
              })),
            },
            token
          );
      const correctedPackedDn = Boolean(correctionWarehouse);
      closeCorrection();
      await load();
      announceDataRefresh("orders");
      showToast({
        tone: "success",
        title: correctedPackedDn ? "Warehouse DN corrected" : "Order corrected",
        message:
          result.message ||
          (correctedPackedDn
            ? "Reprint the corrected DN before delivery."
            : "Reserved stock was recalculated automatically."),
      });
    } catch (error) {
      showToast({ tone: "error", title: "Correction failed", message: error.message });
    } finally {
      setSavingCorrection(false);
    }
  };

  const renderOrderItems = (order) => {
    const items = sortOrderItemsByName(order.items || []);
    const warehouseFulfillments = order.warehouse_fulfillments || [];
    const totalPairs = items.reduce(
      (sum, item) => sum + Number(item.qty_ordered || 0),
      0
    );
    const totalCartons = items.reduce((sum, item) => {
      const pairs = Number(item.qty_ordered || 0);
      const pairsPerCarton = Number(item.inner_boxes_per_outer_box || 0);
      return pairsPerCarton > 0 ? sum + pairs / pairsPerCarton : sum;
    }, 0);
    const cartonLabel = Number.isInteger(totalCartons)
      ? formatNumber(totalCartons)
      : totalCartons.toLocaleString(undefined, { maximumFractionDigits: 2 });

    if (warehouseFulfillments.length) {
      return (
        <div className="min-w-[420px] space-y-2.5">
          <div className="space-y-2">
            {warehouseFulfillments.map((fulfillment) => {
              const dnNumber =
                fulfillment.delivery_note_number ||
                fulfillment.warehouse_slip_number ||
                "DN pending";
              const fulfillmentCartons = Number(fulfillment.cartons || 0);
              const fulfillmentCartonLabel = Number.isInteger(fulfillmentCartons)
                ? formatNumber(fulfillmentCartons)
                : fulfillmentCartons.toLocaleString(undefined, {
                    maximumFractionDigits: 2,
                  });
              const currentItems = getCurrentDnItems(fulfillment.items || []);
              const fulfillmentStatus = String(
                fulfillment.status || "PLANNED"
              ).toUpperCase();
              const isHistorical = INACTIVE_DN_STATUSES.has(fulfillmentStatus);

              return (
                <div
                  key={`${order.id}:${fulfillment.warehouse_id}:${dnNumber}`}
                  className="overflow-hidden rounded-xl border-2 border-slate-400 bg-white"
                >
                  <div className="border-b-2 border-slate-400 bg-slate-200 px-3 py-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="font-black text-slate-950">{dnNumber}</p>
                        <p className="text-[11px] font-bold text-slate-700">
                          {fulfillment.name || "Warehouse"}
                        </p>
                      </div>
                      <span className={`rounded-full px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${
                        isHistorical
                          ? "bg-slate-700 text-white"
                          : "bg-white text-slate-700"
                      }`}>
                        {getDnStatusLabel(fulfillment)}
                      </span>
                    </div>
                  </div>
                  <div className="space-y-1.5 px-3 py-2.5">
                    {currentItems.length ? (
                      currentItems.map((item) => (
                        <div
                          key={item.order_item_id || item.allocation_id || `${item.finished_good_id}:${item.quantity}`}
                          className="text-xs font-semibold leading-5 text-slate-950"
                        >
                          {item.finished_good_id} - {item.article_code || item.product_name}{item.color ? ` - ${item.color}` : ""} - {formatNumber(item.quantity)} {item.unit || "pairs"}
                        </div>
                      ))
                    ) : (
                      <p className="text-xs font-semibold italic text-slate-600">
                        {fulfillmentStatus === "REASSIGNED"
                          ? `No current items. Reassigned to ${
                              (fulfillment.reassigned_to_delivery_note_numbers || []).join(", ") || "another warehouse DN"
                            }.`
                          : fulfillmentStatus === "VOID"
                            ? "This DN is void and is kept only for history."
                          : "No active items"}
                      </p>
                    )}
                  </div>
                  <div className="border-t-2 border-slate-400 bg-slate-100 px-3 py-2 text-xs font-black text-slate-950">
                    {isHistorical ? "Historical DN — excluded from current totals" : `${fulfillmentCartonLabel} CTN / ${formatNumber(fulfillment.pairs || 0)} pairs`}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-2 text-xs font-bold text-indigo-800">
            Overall order: {cartonLabel} CTN
            <span className="ml-1 font-medium text-indigo-600">
              / {formatNumber(totalPairs)} pairs
            </span>
          </div>
        </div>
      );
    }

    return (
      <div className="space-y-1.5">
        {items.map((item) => (
          <div key={item.id} className="flex flex-wrap items-center gap-x-1.5 leading-5">
            <span>{item.finished_good_id}</span>
            <span>- {item.product_name}</span>
            {item.color ? <span>- {item.color}</span> : null}
            <span>- {formatNumber(item.qty_ordered)} {item.unit}</span>
          </div>
        ))}
        <div className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-2 text-xs font-bold text-indigo-800">
          Total ordered: {cartonLabel} CTN
          <span className="ml-1 font-medium text-indigo-600">
            / {formatNumber(totalPairs)} pairs
          </span>
        </div>
      </div>
    );
  };

  const filteredOrders = orders;

  const filteredAvailability = useMemo(() => {
    return availability.filter((item) => {
      const query = stockSearch.toLowerCase();
      return (
        item.name?.toLowerCase().includes(query) ||
        item.article_code?.toLowerCase().includes(query) ||
        item.color?.toLowerCase().includes(query)
      );
    });
  }, [availability, stockSearch]);

  const deliveryNoteNumbersByOrderId = useMemo(() => {
  return new Map(
    orders
      .filter((order) => order.delivery_note_number)
      .map((order) => [Number(order.id), order.delivery_note_number])
  );
}, [orders]);

  const escapeHtml = (value) =>
    String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");

  const formatPrintNumber = (value) =>
    Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: 2 });

  const getDnClassTypeLabel = (item = {}) => {
    const catalogueProduct =
      availabilityById.get(String(item.finished_good_id || "")) || {};
    const nClass = String(
      catalogueProduct.n_classification || item.n_classification || ""
    )
      .trim()
      .toUpperCase();
    const normalizedNClass = ["N1", "N2"].includes(nClass) ? nClass : "";
    const typeSign =
      Number(catalogueProduct.is_commission ?? item.is_commission ?? 0) === 1
        ? "%"
        : "NSB";
    return normalizedNClass
      ? `${normalizedNClass} (${typeSign})`
      : `(${typeSign})`;
  };

  const exportDeliveryNoteExcel = async (order = {}) => {
    try {
      setExportingDnOrderId(Number(order.id));
      const prepared = await api.prepareOrderDeliveryNote(order.id, token);
      const preparedOrder = prepared.data || {};
      const fulfillments = (preparedOrder.warehouse_fulfillments || [])
        .filter(
          (fulfillment) =>
            !INACTIVE_DN_STATUSES.has(
              String(fulfillment.status || "").toUpperCase()
            )
        )
        .map((fulfillment) => ({
          ...fulfillment,
          items: getCurrentDnItems(fulfillment.items || []),
        }))
        .filter((fulfillment) => fulfillment.items.length > 0);
      if (!fulfillments.length) {
        throw new Error("This order has no current warehouse delivery notes to export.");
      }

      const xlsxModule = await import("xlsx-js-style");
      const XLSX = xlsxModule.default || xlsxModule;
      const cleanSheetName = (value, index) => {
        const cleaned = String(value || `DN ${index + 1}`)
          .replace(/[\\/?*:[\]]/g, "-")
          .trim()
          .slice(0, 31);
        return cleaned || `DN ${index + 1}`;
      };
      const deliveryNoteNumbers = fulfillments
        .map(
          (fulfillment) =>
            fulfillment.delivery_note_number ||
            fulfillment.warehouse_slip_number
        )
        .filter(Boolean);
      const workbook = XLSX.utils.book_new();
      const usedSheetNames = new Set();
      const printedAt = new Date();
      const orderPlacedEnglishDate = formatEnglishDate(
        preparedOrder.created_at,
        { includeTime: false }
      );
      const orderPlacedNepaliDate = formatNepaliDate(preparedOrder.created_at);
      const orderPlacedTime = formatTime(preparedOrder.created_at);
      const printedEnglishDate = formatEnglishDate(printedAt, {
        includeTime: false,
      });
      const printedNepaliDate = formatNepaliDate(printedAt);
      const printedTime = printedAt.toLocaleTimeString();
      const borderSide = {
        style: "thin",
        color: { rgb: "111111" },
      };
      const border = {
        top: borderSide,
        bottom: borderSide,
        left: borderSide,
        right: borderSide,
      };
      const applyCellStyle = (sheet, range, style) => {
        const decoded = XLSX.utils.decode_range(range);
        for (let rowIndex = decoded.s.r; rowIndex <= decoded.e.r; rowIndex += 1) {
          for (
            let columnIndex = decoded.s.c;
            columnIndex <= decoded.e.c;
            columnIndex += 1
          ) {
            const address = XLSX.utils.encode_cell({
              r: rowIndex,
              c: columnIndex,
            });
            if (!sheet[address]) sheet[address] = { t: "s", v: "" };
            sheet[address].s = {
              ...(sheet[address].s || {}),
              ...style,
              border: style.border || sheet[address].s?.border,
            };
          }
        }
      };

      fulfillments.forEach((fulfillment, fulfillmentIndex) => {
        const dnNumber =
          fulfillment.delivery_note_number ||
          fulfillment.warehouse_slip_number ||
          `DN ${fulfillmentIndex + 1}`;
        const sourceItems = fulfillment.items || [];
        // Leave enough vertical room for totals, signatures, and a handwritten
        // remarks box without shrinking the delivery note during A4 printing.
        const rowsPerPage = 22;
        const itemPages = [];
        for (let itemIndex = 0; itemIndex < sourceItems.length; itemIndex += rowsPerPage) {
          itemPages.push(sourceItems.slice(itemIndex, itemIndex + rowsPerPage));
        }
        if (!itemPages.length) itemPages.push([]);

        itemPages.forEach((pageItems, pageIndex) => {
          const overallCartons = Number(fulfillment.cartons || 0);
          const overallPairs = Number(fulfillment.pairs || 0);
          const pageCartons = pageItems.reduce((total, item) => {
            const pairsPerCarton = Number(item.pairs_per_carton || 0);
            return (
              total +
              (pairsPerCarton > 0
                ? Number(item.quantity || 0) / pairsPerCarton
                : 0)
            );
          }, 0);
          const pagePairs = pageItems.reduce(
            (total, item) => total + Number(item.quantity || 0),
            0
          );
          const leftDetails = [
            `Order ID: #${preparedOrder.id}`,
            `Delivery Note: ${dnNumber}`,
            `Warehouse: ${fulfillment.name || "-"}`,
            `Order Placed: ${orderPlacedEnglishDate} · BS ${orderPlacedNepaliDate} · ${orderPlacedTime}`,
            `Created By: ${preparedOrder.created_by_name || "-"}`,
            `Printed: ${printedEnglishDate} · ${printedNepaliDate} · ${printedTime}`,
            `Printed By: ${user?.name || "User"}`,
          ].join("\n");
          const rightDetails = [
            `Customer: ${preparedOrder.customer_name || "-"}`,
            `Phone: ${preparedOrder.customer_phone || "-"}`,
            `Address: ${preparedOrder.customer_address || "-"}`,
            `PAN: ${preparedOrder.pan_number || "-"}`,
            `Notes: ${preparedOrder.notes || "-"}`,
            `Transport: ${preparedOrder.transport_name || "-"}`,
          ].join("\n");
          const tableRows = Array.from({ length: rowsPerPage }, (_, rowIndex) => {
            const item = pageItems[rowIndex];
            if (!item) return ["", "", "", "", "", "", "", ""];
            const pairs = Number(item.quantity || 0);
            const pairsPerCarton = Number(item.pairs_per_carton || 0);
            return [
              pageIndex * rowsPerPage + rowIndex + 1,
              Number(item.finished_good_id || 0) || "",
              item.size || "-",
              getDnClassTypeLabel(item),
              item.product_name || item.article_code || "-",
              fulfillment.name || "-",
              pairsPerCarton > 0 ? pairs / pairsPerCarton : "",
              pairs,
            ];
          });
          const itemStartRowIndex = 9;
          const itemEndRowIndex = itemStartRowIndex + rowsPerPage - 1;
          const pageTotalRowIndex = itemEndRowIndex + 1;
          const warehouseTotalRowIndex = pageTotalRowIndex + 1;
          const spacerRowIndex = warehouseTotalRowIndex + 1;
          const signatureRowIndex = spacerRowIndex + 1;
          const remarksRowIndex = signatureRowIndex + 1;
          const sheetRows = [
            ["DELIVERY NOTE", "", "", "", "", "", "", `Page ${pageIndex + 1} of ${itemPages.length}`],
            [`${dnNumber} · ${fulfillment.name || "Warehouse"} · Overall Total: ${formatPrintNumber(overallCartons)} CTN`, "", "", "", "", "", "", ""],
            [leftDetails, "", "", "", rightDetails, "", "", ""],
            ["", "", "", "", "", "", "", ""],
            ["", "", "", "", "", "", "", ""],
            ["", "", "", "", "", "", "", ""],
            ["", "", "", "", "", "", "", ""],
            ["", "", "", "", "", "", "", ""],
            ["S.No", "F.G. ID", "Size", "N Class / Type", "Description of Goods", "Warehouse", "Carton", "Pairs"],
            ...tableRows,
            ["This page", "", "", "", "", "", pageCartons, pagePairs],
            [`${fulfillment.name || "Warehouse"} total`, "", "", "", "", "", overallCartons, overallPairs],
            ["", "", "", "", "", "", "", ""],
            ["___________________\nPacked / Delivered By", "", "___________________\nChecked By", "", "", "", "___________________\nReceived By", ""],
            ["Remarks:\n\n", "", "", "", "", "", "", ""],
          ];
          const sheet = XLSX.utils.aoa_to_sheet(sheetRows);
          sheet["!merges"] = [
            { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
            { s: { r: 1, c: 0 }, e: { r: 1, c: 7 } },
            { s: { r: 2, c: 0 }, e: { r: 7, c: 3 } },
            { s: { r: 2, c: 4 }, e: { r: 7, c: 7 } },
            { s: { r: pageTotalRowIndex, c: 0 }, e: { r: pageTotalRowIndex, c: 5 } },
            { s: { r: warehouseTotalRowIndex, c: 0 }, e: { r: warehouseTotalRowIndex, c: 5 } },
            { s: { r: signatureRowIndex, c: 0 }, e: { r: signatureRowIndex, c: 1 } },
            { s: { r: signatureRowIndex, c: 2 }, e: { r: signatureRowIndex, c: 5 } },
            { s: { r: signatureRowIndex, c: 6 }, e: { r: signatureRowIndex, c: 7 } },
            { s: { r: remarksRowIndex, c: 0 }, e: { r: remarksRowIndex, c: 7 } },
          ];
          sheet["!cols"] = [
            { wch: 7 },
            { wch: 10 },
            { wch: 11 },
            { wch: 14 },
            { wch: 31 },
            { wch: 18 },
            { wch: 11 },
            { wch: 11 },
          ];
          sheet["!rows"] = Array.from({ length: sheetRows.length }, (_, rowIndex) => ({
            hpt:
              rowIndex === 0
                ? 27
                : rowIndex === 1
                  ? 23
                  : rowIndex >= 2 && rowIndex <= 7
                    ? 18
                    : rowIndex === signatureRowIndex
                      ? 38
                      : rowIndex === remarksRowIndex
                        ? 58
                      : 20,
          }));
          sheet["!margins"] = {
            left: 0.3,
            right: 0.3,
            top: 0.35,
            bottom: 0.35,
            header: 0.1,
            footer: 0.1,
          };
          sheet["!pageSetup"] = {
            paperSize: 9,
            orientation: "portrait",
            fitToWidth: 1,
            fitToHeight: 1,
          };

          applyCellStyle(sheet, "A1:G1", {
            font: { name: "Arial", sz: 20, bold: true },
            alignment: { horizontal: "center", vertical: "center" },
          });
          applyCellStyle(sheet, "H1:H1", {
            font: { name: "Arial", sz: 10, bold: true },
            alignment: { horizontal: "right", vertical: "center" },
          });
          applyCellStyle(sheet, "A2:H2", {
            font: { name: "Arial", sz: 13, bold: true },
            alignment: { horizontal: "center", vertical: "center" },
            border,
          });
          applyCellStyle(sheet, "A3:D8", {
            font: { name: "Arial", sz: 11 },
            alignment: {
              horizontal: "left",
              vertical: "top",
              wrapText: true,
            },
            border,
          });
          applyCellStyle(sheet, "E3:H8", {
            font: { name: "Arial", sz: 11 },
            alignment: {
              horizontal: "left",
              vertical: "top",
              wrapText: true,
            },
            border,
          });
          applyCellStyle(sheet, "A9:H9", {
            font: { name: "Arial", sz: 11, bold: true },
            fill: {
              patternType: "solid",
              fgColor: { rgb: "E7E7E7" },
            },
            alignment: { horizontal: "center", vertical: "center", wrapText: true },
            border,
          });
          applyCellStyle(sheet, `A10:H${itemEndRowIndex + 1}`, {
            font: { name: "Arial", sz: 10 },
            alignment: { vertical: "center", wrapText: true },
            border,
          });
          applyCellStyle(
            sheet,
            `A${pageTotalRowIndex + 1}:H${warehouseTotalRowIndex + 1}`,
            {
            font: { name: "Arial", sz: 11, bold: true },
            alignment: { vertical: "center" },
            border,
            }
          );
          applyCellStyle(sheet, `G10:H${warehouseTotalRowIndex + 1}`, {
            alignment: { horizontal: "right", vertical: "center" },
          });
          applyCellStyle(
            sheet,
            `A${signatureRowIndex + 1}:H${signatureRowIndex + 1}`,
            {
            font: { name: "Arial", sz: 10, bold: true },
            alignment: { horizontal: "center", vertical: "bottom", wrapText: true },
            }
          );
          applyCellStyle(
            sheet,
            `A${remarksRowIndex + 1}:H${remarksRowIndex + 1}`,
            {
              font: { name: "Arial", sz: 11, bold: true },
              alignment: { horizontal: "left", vertical: "top", wrapText: true },
              border,
            }
          );

          const baseSheetName = `${dnNumber}${
            itemPages.length > 1 ? ` P${pageIndex + 1}` : ""
          }`;
          let sheetName = cleanSheetName(baseSheetName, fulfillmentIndex);
          let suffix = 2;
          while (usedSheetNames.has(sheetName)) {
            const suffixText = `-${suffix}`;
            sheetName = `${cleanSheetName(baseSheetName, fulfillmentIndex).slice(
              0,
              31 - suffixText.length
            )}${suffixText}`;
            suffix += 1;
          }
          usedSheetNames.add(sheetName);
          XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
        });
      });

      const reference = deliveryNoteNumbers.length
        ? deliveryNoteNumbers.join("-")
        : `order-${preparedOrder.id}`;
      const safeReference = reference
        .replace(/[^a-z0-9-]+/gi, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80);
      XLSX.writeFile(
        workbook,
        `${safeReference || `order-${preparedOrder.id}`}-delivery-notes.xlsx`,
        { cellDates: true, cellStyles: true }
      );
      showToast({
        tone: "success",
        title: "DN Excel exported",
        message: `${fulfillments.length} warehouse DN${
          fulfillments.length === 1 ? "" : "s"
        } exported in separate sheets.`,
      });
    } catch (error) {
      const shortages = Array.isArray(error.data?.shortages)
        ? error.data.shortages
        : [];
      const shortageDetails = shortages
        .map(formatWarehouseShortage)
        .join(" · ");
      showToast({
        tone: "error",
        title: "Could not export DN Excel",
        message: shortageDetails
          ? `${error.message} ${shortageDetails}`
          : error.message,
      });
    } finally {
      setExportingDnOrderId(null);
    }
  };

  const printDeliveryNote = async (order = {}, printOptions = {}) => {
    const printWindow = window.open("", "_blank", "width=1000,height=760");

    if (!printWindow) {
      showToast({
        tone: "error",
        title: "Print blocked",
        message: "Allow popups for this site and try printing again.",
      });
      return;
    }

    printWindow.document.open();
    printWindow.document.write(`<!doctype html><html><body style="font-family:Arial;padding:40px;text-align:center"><h2>Preparing warehouse delivery note…</h2><p>Please wait while the warehouse quantities are fixed.</p></body></html>`);
    printWindow.document.close();

    let preparedOrder;
    try {
      const prepared = await api.prepareOrderDeliveryNote(
        order.id,
        token,
        printOptions.existingOnly
          ? {
              existing_only: true,
              ...(Number(printOptions.warehouseId) > 0
                ? { warehouse_id: Number(printOptions.warehouseId) }
                : {}),
            }
          : {}
      );
      preparedOrder = prepared.data;
    } catch (error) {
      printWindow.close();
      const shortages = Array.isArray(error.data?.shortages)
        ? error.data.shortages
        : [];
      const shortageDetails = shortages
        .map(formatWarehouseShortage)
        .join(" · ");
      showToast({
        tone: "error",
        title: "Could not prepare DN",
        message: shortageDetails
          ? `${error.message} ${shortageDetails}`
          : error.message,
      });
      return;
    }

    const now = new Date();
    const englishDate = formatEnglishDate(now, { includeTime: false });
    const nepaliDate = formatNepaliDate(now);
    const currentTime = now.toLocaleTimeString();
    const orderPlacedEnglishDate = formatEnglishDate(preparedOrder.created_at, {
      includeTime: false,
    });
    const orderPlacedNepaliDate = formatNepaliDate(preparedOrder.created_at);
    const orderPlacedTime = formatTime(preparedOrder.created_at);
    const deliveryNoteNumber =
      preparedOrder.delivery_note_number ||
      (preparedOrder.warehouse_delivery_note_numbers || []).join(", ") ||
      deliveryNoteNumbersByOrderId.get(Number(preparedOrder.id)) ||
      "-";
    const preparedFulfillments = new Map(
      (preparedOrder.warehouse_fulfillments || []).map((fulfillment) => [
        Number(fulfillment.warehouse_id),
        fulfillment,
      ])
    );

    const printableAllocationsByItem = new Map();
    let invalidAllocationItem = null;
    (preparedOrder.items || []).forEach((item) => {
      const sourceAllocations = (item.warehouse_allocations || []).filter(
        (allocation) => Number(allocation.quantity || 0) > 0
      );
      const activeAllocations = sourceAllocations.filter((allocation) => {
        const status = String(allocation.allocation_status || "")
          .trim()
          .toUpperCase();
        // Legacy allocations have no status. Modern OUT_OF_STOCK and RELEASED
        // records are history/shortage records and do not belong on the DN.
        return !status || status === "PLANNED" || status === "DEDUCTED";
      });
      const printableAllocations = sourceAllocations.length
        ? activeAllocations
        : [
            {
              warehouse_id: null,
              warehouse_name: "Source not recorded",
              quantity: Number(item.qty_ordered || 0),
              print_group_code_snapshot: "LEGACY_UNALLOCATED",
              print_group_name_snapshot: "Legacy / Unallocated",
              print_group_display_order: 999,
            },
          ];

      const activePairs = printableAllocations.reduce(
        (sum, allocation) => sum + Number(allocation.quantity || 0),
        0
      );
      const orderedPairs = Number(item.qty_ordered || 0);
      if (activePairs > orderedPairs + 0.001 && !invalidAllocationItem) {
        invalidAllocationItem = {
          name: item.product_name || `FG.ID ${item.finished_good_id}`,
          activePairs,
          orderedPairs,
        };
      }

      // Partial delivery can produce several history rows for one item in the
      // same warehouse (for example 2 delivered + 28 pending). Print one
      // consolidated product row while keeping the raw records in the audit UI.
      const allocationsByWarehouse = new Map();
      printableAllocations.forEach((allocation) => {
        const key = String(allocation.warehouse_id || "UNASSIGNED");
        const existing = allocationsByWarehouse.get(key);
        if (existing) {
          existing.quantity += Number(allocation.quantity || 0);
        } else {
          allocationsByWarehouse.set(key, {
            ...allocation,
            quantity: Number(allocation.quantity || 0),
          });
        }
      });
      printableAllocationsByItem.set(Number(item.id), [
        ...allocationsByWarehouse.values(),
      ]);
    });

    if (invalidAllocationItem) {
      printWindow.close();
      showToast({
        tone: "error",
        title: "Could not print incorrect DN",
        message: `${invalidAllocationItem.name} has ${formatNumber(invalidAllocationItem.activePairs)} allocated pairs but the order contains only ${formatNumber(invalidAllocationItem.orderedPairs)} pairs. Correct the warehouse allocation before printing.`,
      });
      return;
    }

    const groupedRows = new Map();
    (preparedOrder.items || []).forEach((item) => {
      const pairsPerCarton = Number(
        item.inner_boxes_per_outer_box || 0
      );
      const printableAllocations =
        printableAllocationsByItem.get(Number(item.id)) || [];

      printableAllocations.forEach((allocation) => {
        const groupCode =
          allocation.print_group_code_snapshot || "LEGACY_UNALLOCATED";
        const groupKey = `warehouse:${allocation.warehouse_id || "UNASSIGNED"}`;
        if (!groupedRows.has(groupKey)) {
          const fulfillment = preparedFulfillments.get(
            Number(allocation.warehouse_id)
          );
          const warehouseNumber = groupCode.match(/^WAREHOUSE_(\d+)$/)?.[1];
          groupedRows.set(groupKey, {
            code: groupCode,
            name:
              fulfillment?.name ||
              allocation.print_group_name_snapshot ||
              "Legacy / Unallocated",
            warehouseSlipNumber:
              fulfillment?.warehouse_slip_number ||
              `${deliveryNoteNumber}-W${warehouseNumber || allocation.warehouse_id || "UNASSIGNED"}`,
            status: fulfillment?.status || "PLANNED",
            displayOrder: Number(
              allocation.print_group_display_order || 999
            ),
            rows: [],
          });
        }
        const pairs = Number(allocation.quantity || 0);
        groupedRows.get(groupKey).rows.push({
          finishedGoodId: item.finished_good_id || "-",
          articleCode: item.article_code || "-",
          productName: item.product_name || "-",
          color: item.color || "-",
          size: item.size || "-",
          classType: getDnClassTypeLabel(item),
          warehouseName: allocation.warehouse_name || "-",
          pairs,
          cartons: pairsPerCarton > 0 ? pairs / pairsPerCarton : 0,
        });
      });
    });

    const groups = [...groupedRows.values()].sort(
      (left, right) =>
        left.displayOrder - right.displayOrder ||
        left.name.localeCompare(right.name)
    );
    groups.forEach((group) => {
      group.rows.sort((left, right) =>
        getOrderItemSortLabel(left).localeCompare(
          getOrderItemSortLabel(right),
          undefined,
          { numeric: true, sensitivity: "base" }
        )
      );
    });
    const overallCartons = groups.reduce(
      (total, group) =>
        total + group.rows.reduce((sum, row) => sum + row.cartons, 0),
      0
    );
    const overallPairs = groups.reduce(
      (total, group) =>
        total + group.rows.reduce((sum, row) => sum + row.pairs, 0),
      0
    );
    const warehouseCartonBreakdown = groups
      .map((group) => {
        const cartons = group.rows.reduce((sum, row) => sum + row.cartons, 0);
        return `${group.name}: ${formatPrintNumber(cartons)} CTN`;
      })
      .join(" · ");
    // Each actual warehouse starts on its own paper. A warehouse only continues
    // onto another paper when its own item count cannot fit safely on one A4 page.
    // Windows and macOS Chrome use slightly different print font metrics.
    // Eighteen rows leaves enough room for totals, signatures, and remarks on both.
    const rowsPerPage = 18;
    const pages = groups.flatMap((group) => {
      const chunks = [];
      for (let index = 0; index < group.rows.length; index += rowsPerPage) {
        chunks.push(group.rows.slice(index, index + rowsPerPage));
      }
      return (chunks.length ? chunks : [[]]).map((rows, index) => ({
        ...group,
        rows,
        groupPage: index + 1,
        groupPages: Math.max(1, chunks.length),
        groupPairs: group.rows.reduce((sum, row) => sum + row.pairs, 0),
        groupCartons: group.rows.reduce((sum, row) => sum + row.cartons, 0),
      }));
    });

    let pageHtml = pages
      .map((page, pageIndex) => {
        const pagePairs = page.rows.reduce((sum, row) => sum + row.pairs, 0);
        const pageCartons = page.rows.reduce(
          (sum, row) => sum + row.cartons,
          0
        );
        const itemsHtml = page.rows
          .map(
            (item, index) => `
              <tr>
                <td>${page.groupPage === 1 ? index + 1 : page.groupPage * rowsPerPage - rowsPerPage + index + 1}</td>
                <td>${escapeHtml(item.finishedGoodId)}</td>
                <td class="nowrap">${escapeHtml(item.size)}</td>
                <td class="nowrap class-type">${escapeHtml(item.classType)}</td>
                <td>${escapeHtml(item.productName)}</td>
                <td>${escapeHtml(item.warehouseName)}</td>
                <td class="number">${formatPrintNumber(item.cartons)}</td>
                <td class="number">${formatPrintNumber(item.pairs)}</td>
              </tr>`
          )
          .join("");

        return `
          <section class="print-page${pageIndex === pages.length - 1 ? " last" : ""}">
            <div class="page-indicator">Page ${pageIndex + 1} of ${pages.length}</div>
            <div class="warehouse-title">
              <div>${escapeHtml(page.warehouseSlipNumber)} · ${escapeHtml(page.name)}</div>
              <div class="warehouse-summary">
                All warehouses: ${escapeHtml(warehouseCartonBreakdown)}
                · Overall total: ${formatPrintNumber(overallCartons)} CTN / ${formatPrintNumber(overallPairs)} pairs
              </div>
            </div>
            <table class="top-grid">
              <tr>
                <td width="52%">
                  <strong>Order ID:</strong> #${escapeHtml(preparedOrder.id)}<br/>
                  ${preparedOrder.delivery_note_number ? `<strong>Master DN:</strong> ${escapeHtml(deliveryNoteNumber)}<br/>` : ""}
                  <strong>Delivery Note:</strong> ${escapeHtml(page.warehouseSlipNumber)}<br/>
                  <strong>Warehouse:</strong> ${escapeHtml(page.name)}<br/>
                  <strong>Order Placed:</strong> ${escapeHtml(orderPlacedEnglishDate)} · BS ${escapeHtml(orderPlacedNepaliDate)} · ${escapeHtml(orderPlacedTime)}<br/>
                  <strong>Created By:</strong> ${escapeHtml(preparedOrder.created_by_name || "-")}<br/>
                  <strong>Printed:</strong> ${escapeHtml(englishDate)} · ${escapeHtml(nepaliDate)} · ${escapeHtml(currentTime)}<br/>
                  <strong>Printed By:</strong> ${escapeHtml(user?.name || "User")}<br/>
                  <strong>Print Count:</strong> __DN_PRINT_COUNT__
                </td>
                <td width="48%">
                  <strong>Customer:</strong> ${escapeHtml(preparedOrder.customer_name || "-")}<br/>
                  <strong>Phone:</strong> ${escapeHtml(preparedOrder.customer_phone || "-")}<br/>
                  <strong>Address:</strong> ${escapeHtml(preparedOrder.customer_address || "-")}<br/>
                  <strong>PAN:</strong> ${escapeHtml(preparedOrder.pan_number || "-")}<br/>
                  <strong>Notes: </strong> ${escapeHtml(preparedOrder.notes || "-")}<br/>
                  <strong>Transport:</strong> ${escapeHtml(preparedOrder.transport_name || "-")}
                </td>
              </tr>
            </table>
            <table class="items">
              <thead>
                <tr>
                  <th>S.No</th><th>F.G. ID</th><th>Size</th><th>N Class / Type</th>
                  <th>Description of Goods</th><th>Warehouse</th><th>Carton</th><th>Pairs</th>
                </tr>
              </thead>
              <tbody>${itemsHtml}</tbody>
            </table>
            <table class="totals">
              <tr><td class="label">This page</td><td>${formatPrintNumber(pageCartons)} CTN</td><td>${formatPrintNumber(pagePairs)} pairs</td></tr>
              <tr><td class="label">${escapeHtml(page.name)} total</td><td>${formatPrintNumber(page.groupCartons)} CTN</td><td>${formatPrintNumber(page.groupPairs)} pairs</td></tr>
            </table>
            <div class="signature">
              <div>___________________<br/>Packed / Delivered By</div>
              <div>___________________<br/>Checked By</div>
              <div>___________________<br/>Received By</div>
            </div>
            <div class="remarks"><strong>Remarks:</strong></div>
          </section>`;
      })
      .join("");

    try {
      const printResult = await api.logOrderPrint(preparedOrder.id, token, {
        print_type: "warehouse_delivery_slips",
        warehouse_groups: groups.map((group) => group.name),
        warehouse_slips: groups.map((group) => ({
          warehouse: group.name,
          slip_number: group.warehouseSlipNumber,
          status: group.status,
          cartons: group.rows.reduce((sum, row) => sum + row.cartons, 0),
          pairs: group.rows.reduce((sum, row) => sum + row.pairs, 0),
        })),
      });
      const printCount = Number(printResult?.data?.print_count || 0);
      pageHtml = pageHtml.replaceAll("__DN_PRINT_COUNT__", String(printCount));
      setOrders((current) =>
        current.map((currentOrder) =>
          Number(currentOrder.id) === Number(preparedOrder.id)
            ? {
                ...currentOrder,
                delivery_note_print_count: printCount,
                delivery_note_printed_at:
                  printResult?.data?.printed_at || currentOrder.delivery_note_printed_at,
              }
            : currentOrder
        )
      );
    } catch (error) {
      printWindow.close();
      showToast({
        tone: "error",
        title: "Could not record DN print",
        message: error.message,
      });
      return;
    }

    printWindow.document.open();
    printWindow.document.write(`
      <!doctype html>
      <html>
        <head>
          <title>${escapeHtml(deliveryNoteNumber)} · Warehouse Delivery Note</title>
          <style>
            * { box-sizing: border-box; }
            body { margin: 0; color: #000; font-family: Arial, sans-serif; font-size: 16px; }
            @page { size: A4 portrait; margin: 8mm; }
            .print-page { position: relative; width: 194mm; min-height: 260mm; height: auto; overflow: visible; padding-bottom: 6mm; page-break-after: always; break-after: page; }
            .print-page.last { page-break-after: auto; break-after: auto; }
            .page-indicator { margin: 0 0 3px; text-align: right; font-size: 14px; font-weight: 700; }
            .header { text-align: center; font-size: 26px; font-weight: 800; letter-spacing: .08em; }
            .warehouse-title { margin: 5px 0 7px; border: 2px solid #111; padding: 6px 10px; text-align: center; font-size: 18px; font-weight: 800; }
            .warehouse-summary { margin-top: 3px; font-size: 14px; font-weight: 700; }
            table { width: 100%; border-collapse: collapse; }
            .top-grid { margin-bottom: 6px; }
            .top-grid td { border: 1px solid #111; padding: 6px 8px; font-size: 16px; line-height: 1.25; vertical-align: top; }
            .items th, .items td { border: 1px solid #111; padding: 5px 7px; vertical-align: top; line-height: 1.2; }
            .items th { background: #eee; text-align: left; font-size: 16px; }
            .items td { font-size: 16px; }
            .items th:nth-child(1) { width: 6%; }
            .items th:nth-child(2) { width: 7%; }
            .items th:nth-child(3) { width: 9%; }
            .items th:nth-child(4) { width: 11%; }
            .items th:nth-child(5) { width: 30%; }
            .items th:nth-child(6) { width: 19%; }
            .items th:nth-child(7), .items th:nth-child(8) { width: 9%; }
            .items td:first-child, .items td:nth-child(2), .items td:nth-child(3), .items td:nth-child(4), .number { text-align: center; }
            .class-type { font-weight: 700; }
            .items tbody td { vertical-align: middle; }
            .nowrap { white-space: nowrap; }
            .totals { margin-top: 4px; }
            .totals td { border: 1px solid #111; padding: 6px; font-size: 15px; font-weight: 700; text-align: center; }
            .totals .label { text-align: right; }
            .signature { margin-top: 22px; display: flex; justify-content: space-between; }
            .signature div { width: 30%; text-align: center; font-size: 15px; line-height: 1.5; }
            .remarks { margin-top: 12px; min-height: 58px; border: 1.5px solid #111; padding: 7px 9px; font-size: 15px; }
            tr, .totals, .signature, .remarks { break-inside: avoid; page-break-inside: avoid; }
            @media print {
              html, body { width: 210mm; }
              .print-page { min-height: 260mm; }
            }
            @media screen { body { background: #e5e7eb; padding: 20px; } .print-page { margin: 0 auto 20px; background: white; } }
          </style>
        </head>
        <body>${pageHtml}</body>
      </html>
    `);

    printWindow.document.close();

    let didPrint = false;
    const fitDeliveryNoteRows = () => {
      const printablePages = printWindow.document.querySelectorAll(".print-page");

      printablePages.forEach((pageElement) => {
        const rows = [...pageElement.querySelectorAll(".items tbody tr")];
        const tbody = pageElement.querySelector(".items tbody");
        const totalsTable = pageElement.querySelector(".totals");
        const signature = pageElement.querySelector(".signature");
        const remarks = pageElement.querySelector(".remarks");
        if (!rows.length || !tbody || !totalsTable || !signature || !remarks) return;

        rows.forEach((row) => {
          row.style.height = "auto";
        });

        const pageRect = pageElement.getBoundingClientRect();
        const tbodyRect = tbody.getBoundingClientRect();
        const totalsStyle = printWindow.getComputedStyle(totalsTable);
        const signatureStyle = printWindow.getComputedStyle(signature);
        const remarksStyle = printWindow.getComputedStyle(remarks);
        const totalsMarginTop = Number.parseFloat(totalsStyle.marginTop) || 0;
        const signatureMarginTop = Number.parseFloat(signatureStyle.marginTop) || 0;
        const remarksMarginTop = Number.parseFloat(remarksStyle.marginTop) || 0;
        const naturalRowHeight = Math.max(
          ...rows.map((row) => row.getBoundingClientRect().height)
        );
        const reservedAfterRows =
          totalsTable.getBoundingClientRect().height +
          totalsMarginTop +
          signature.getBoundingClientRect().height +
          signatureMarginTop +
          remarks.getBoundingClientRect().height +
          remarksMarginTop +
          16;
        const availableRowsHeight = Math.max(
          0,
          pageRect.height -
            (tbodyRect.top - pageRect.top) -
            reservedAfterRows
        );
        const fittedRowHeight = Math.min(
          48,
          Math.max(naturalRowHeight, Math.floor(availableRowsHeight / rows.length))
        );

        rows.forEach((row) => {
          row.style.height = `${fittedRowHeight}px`;
        });
      });
    };

    const printNote = () => {
      if (didPrint) return;
      if (printWindow.closed) return;
      didPrint = true;
      fitDeliveryNoteRows();
      printWindow.focus();
      printWindow.print();
    };

    printWindow.onafterprint = () => {
      printWindow.close();
    };

    printWindow.addEventListener("load", () => {
      setTimeout(printNote, 100);
    }, { once: true });

    setTimeout(printNote, 700);
  };

  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="Operations"
        title="Orders"
        description="Review, confirm, pack, and deliver customer orders."
        icon="orders"
        actions={
          <Button icon="plus" onClick={() => navigate("/take-order")}>
            Take Customer Order
          </Button>
        }
      />
      <div className="grid gap-4 md:grid-cols-3">
        <StatCard label="Physical Stock" value={formatNumber(totals.physical)} icon="finishedGoods" />
        <StatCard label="Reserved Stock" value={formatNumber(totals.reserved)} tone="alert" icon="orders" />
        <StatCard label="Available Stock" value={formatNumber(totals.available)} tone="calm" icon="check" />
      </div>

      {canManageOrders ? (
        <SectionCard
          title="Order workflow overview"
          subtitle={
            appliedOrderDateFilters.fiscal_year
              ? `Totals and workflow movements for fiscal year ${appliedOrderDateFilters.fiscal_year}.`
              : "Live totals for every order stage, followed by the latest status movements."
          }
          icon="analytics"
        >
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            {adminOrderStatusCards.map((card) => (
              <button
                type="button"
                key={card.status}
                onClick={() => {
                  setStatusFilter(card.status);
                  setOrderPage(1);
                }}
                className={`rounded-2xl border p-4 text-left shadow-sm transition hover:-translate-y-0.5 hover:shadow-md ${card.tone}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-black uppercase tracking-wide opacity-70">
                      {card.label}
                    </p>
                    <p className="mt-2 text-3xl font-black">
                      {formatNumber(card.orders)}
                    </p>
                    <p className="text-xs font-semibold opacity-70">
                      orders
                    </p>
                  </div>
                  <StatusBadge tone={statusTone[card.status] || "neutral"}>
                    {card.status}
                  </StatusBadge>
                </div>
                <p className="mt-3 text-xs font-black uppercase tracking-wide opacity-60">
                  {["PENDING", "CONFIRMED", "PACKED"].includes(card.status)
                    ? "Remaining reserved"
                    : card.status === "DELIVERED"
                      ? "Delivered total"
                      : "Cancelled total"}
                </p>
                <p className="text-sm font-bold">
                  {formatNumber(card.cartons)} CTN / {formatNumber(card.pairs)} pairs
                </p>
                {card.status === "PACKED" &&
                Number(card.already_delivered_pairs || 0) > 0 ? (
                  <p className="mt-1 text-xs font-semibold opacity-75">
                    Already delivered from these orders: {formatNumber(
                      card.already_delivered_cartons
                    )} CTN / {formatNumber(card.already_delivered_pairs)} pairs
                  </p>
                ) : null}
                <p className="mt-1 text-xs opacity-70">{card.description}</p>
              </button>
            ))}
          </div>

          <div className="mt-5 overflow-hidden rounded-2xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
              <h3 className="text-sm font-black text-slate-900">
                Recent workflow movements
              </h3>
              <p className="text-xs text-slate-500">
                Who moved each order and when it changed stage.
              </p>
            </div>
            {(orderOverview.recent_transitions || []).length ? (
              <div className="divide-y divide-slate-100">
                {(orderOverview.recent_transitions || []).map((movement) => (
                  <div
                    key={movement.id}
                    className="grid gap-2 px-4 py-3 md:grid-cols-[110px_minmax(180px,1fr)_220px_170px] md:items-center"
                  >
                    <strong className="text-sm text-slate-950">
                      {movement.order_id ? `#${movement.order_id}` : "Order"}
                    </strong>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-slate-800">
                        {movement.customer_name || "Customer"}
                      </p>
                      <p className="truncate text-xs text-slate-500">
                        By {movement.user_name || "Unknown user"}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                      <span className="rounded-full bg-slate-100 px-2.5 py-1 text-slate-600">
                        {movement.from_status || "—"}
                      </span>
                      <span className="text-slate-400">→</span>
                      <StatusBadge tone={statusTone[movement.to_status] || "neutral"}>
                        {movement.to_status === "BOOKED" ? "Converted to booking" : movement.to_status}
                      </StatusBadge>
                    </div>
                    <div className="text-xs text-slate-500 md:text-right">
                      <strong className="block text-slate-700">
                        {formatEnglishDate(movement.created_at, { includeTime: false })}
                      </strong>
                      {formatTime(movement.created_at)}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="px-4 py-8 text-center text-sm text-slate-500">
                No recent order status movements were found.
              </p>
            )}
          </div>
        </SectionCard>
      ) : null}

      {false ? <SectionCard
        title="Create order"
        subtitle="Enter the customer first, then add products in whole cartons. The system calculates pairs automatically."
        icon="orders"
      >
        <form className="space-y-5" onSubmit={submit}>
          <div className="flex items-center gap-3 border-b border-slate-200 pb-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-600 text-sm font-black text-white">1</span>
            <div>
              <h3 className="font-bold text-slate-900">Customer and delivery details</h3>
              <p className="text-xs text-slate-500">Who is ordering, where it is going, and which transport will carry it.</p>
            </div>
          </div>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <Field label="Customer name" hint="Choose an existing party name when available to avoid duplicate spellings.">
              <TextInput
                list="known-order-parties"
                value={form.customer_name}
                onChange={(event) =>
                  setForm((current) => ({ ...current, customer_name: event.target.value }))
                }
                onBlur={applyKnownPartySuggestion}
                required
              />
              <datalist id="known-order-parties">
                {knownPartiesForCurrentUser.map((party) => (
                  <option key={`${party.dealer_id}:${party.key}`} value={party.name} />
                ))}
              </datalist>
            </Field>

            <Field label="Customer phone">
              <TextInput
                type="tel"
                maxLength={10}
                pattern="[0-9]{10}"
                value={form.customer_phone}
                onChange={(event) => {
                  const value = event.target.value.replace(/\D/g, "").slice(0, 10);
                  setForm((current) => ({ ...current, customer_phone: value }));
                }}
                required
              />
            </Field>

            <Field label="Customer Address">
              <TextInput
                value={form.customer_address}
                onChange={(event) => {
                  const value = event.target.value.replace(/[^a-zA-Z\s]/g, "");
                  setForm((current) => ({ ...current, customer_address: value }));
                }}
                required
              />
            </Field>

            <Field label="PAN Number">
              <TextInput
                type="text"
                maxLength={9}
                pattern="[0-9]{9}"
                value={form.pan_number}
                onChange={(event) => {
                  const value = event.target.value.replace(/\D/g, "").slice(0, 9);
                  setForm((current) => ({ ...current, pan_number: value }));
                }}
                required
              />
            </Field>

            <Field
              label="Transport Name"
              hint={
                suggestedTransportName
                  ? `Previously used for this customer: ${suggestedTransportName}. You can still type a different transport.`
                  : "The previous transport will be suggested when this customer is recognized."
              }
            >
              <TextInput
                value={form.transport_name}
                onChange={(event) =>
                  setForm((current) => ({ ...current, transport_name: event.target.value }))
                }
                required
              />
              {suggestedTransportName &&
              form.transport_name.trim() !== suggestedTransportName ? (
                <button
                  type="button"
                  onClick={() =>
                    setForm((current) => ({
                      ...current,
                      transport_name: suggestedTransportName,
                    }))
                  }
                  className="mt-2 inline-flex rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100"
                >
                  Use {suggestedTransportName}
                </button>
              ) : null}
            </Field>

            <Field label="Notes">
              <TextInput
                value={form.notes}
                onChange={(event) =>
                  setForm((current) => ({ ...current, notes: event.target.value }))
                }
              />
            </Field>
          </div>

          <div className="flex items-center gap-3 border-b border-slate-200 pb-3 pt-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-indigo-600 text-sm font-black text-white">2</span>
            <div>
              <h3 className="font-bold text-slate-900">Products and cartons</h3>
              <p className="text-xs text-slate-500">Select a product and enter CTN. Pairs are calculated using that product’s packing configuration.</p>
            </div>
          </div>

          <div className="space-y-3">
            {form.items.map((item, index) => {
              const selected = availabilityById.get(String(item.finished_good_id));
              const pairsPerCarton = Number(selected?.inner_boxes_per_outer_box || 0);
              const orderedPairs = Number(item.qty_ordered || 0);
              const availablePairs = Number(selected?.available_qty || 0);
              const availableCartons = pairsPerCarton > 0
                ? Math.floor(availablePairs / pairsPerCarton)
                : 0;
              const exceedsStock = Boolean(selected) && orderedPairs > availablePairs;
              return (
                <div
                  key={index}
                  className={`rounded-2xl border p-4 ${exceedsStock ? "border-red-200 bg-red-50/60" : "border-slate-200 bg-slate-50/60"}`}
                >
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <p className="text-sm font-bold text-slate-700">Item {index + 1}</p>
                    <Button
                      type="button"
                      variant="danger"
                      size="sm"
                      disabled={form.items.length === 1}
                      onClick={() =>
                        setForm((current) => ({
                          ...current,
                          items: current.items.filter((_, itemIndex) => itemIndex !== index),
                        }))
                      }
                    >
                      Remove
                    </Button>
                  </div>
                  <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_0.65fr_1fr_1fr]">
                    <Field label="Product" hint="Search by product name or article code.">
                      <Select
                        options={availability.map((product) => ({
                          value: String(product.id),
                          label: getAdminOrderProductLabel(product),
                        }))}
                        value={selected ? {
                          value: String(selected.id),
                          label: getAdminOrderProductLabel(selected),
                        } : null}
                        onChange={(option) => updateOrderItemProduct(index, option?.value || "")}
                        placeholder="Search and select product..."
                        isClearable
                        menuPortalTarget={document.body}
                        menuPosition="fixed"
                        styles={{
                          control: (base) => ({
                            ...base,
                            minHeight: "44px",
                            borderRadius: "12px",
                            borderColor: "#d1d5db",
                            boxShadow: "none",
                            fontSize: "14px",
                          }),
                          menuPortal: (base) => ({ ...base, zIndex: 9999 }),
                        }}
                      />
                    </Field>
                    <Field label="Order quantity (CTN)" hint="Whole cartons only.">
                      <TextInput
                        type="number"
                        min="1"
                        step="1"
                        value={item.carton_qty}
                        onChange={(event) => updateOrderItemCartons(index, event.target.value)}
                        required
                      />
                    </Field>
                    <div className="rounded-xl border border-indigo-100 bg-indigo-50 px-3.5 py-2.5">
                      <p className="text-xs font-semibold text-indigo-600">Pairs calculated automatically</p>
                      <p className="mt-1 text-lg font-black text-indigo-950">
                        {selected && pairsPerCarton > 0 ? `${formatNumber(orderedPairs)} pairs` : "Select product"}
                      </p>
                      {selected && pairsPerCarton > 0 ? (
                        <p className="text-xs text-indigo-700">{formatNumber(item.carton_qty || 0)} CTN × {formatNumber(pairsPerCarton)} pairs</p>
                      ) : null}
                    </div>
                    <div className={`rounded-xl border px-3.5 py-2.5 ${exceedsStock ? "border-red-200 bg-white text-red-700" : "border-slate-200 bg-white text-slate-600"}`}>
                      <p className="text-xs font-semibold">Available stock</p>
                      <p className="mt-1 font-bold">{selected ? `${formatNumber(availableCartons)} CTN` : "Select product"}</p>
                      {selected ? <p className="text-xs">{formatNumber(availablePairs)} pairs</p> : null}
                      {exceedsStock ? <p className="mt-1 text-xs font-bold">Not enough available stock</p> : null}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">Order total</p>
              <p className="text-lg font-black text-slate-950">
                {formatNumber(createOrderTotals.cartons)} CTN / {formatNumber(createOrderTotals.pairs)} pairs
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              variant="secondary"
              icon="plus"
              onClick={() =>
                setForm((current) => ({
                  ...current,
                  items: [...current.items, { finished_good_id: "", carton_qty: 1, qty_ordered: 0 }],
                }))
              }
            >
              Add another product
            </Button>
            <Button type="submit" icon="check">
              Reserve order
            </Button>
            </div>
          </div>
        </form>
      </SectionCard> : null}

      <SectionCard
        title="Orders"
        subtitle={
          canManageOrders
            ? "Admin can move orders through confirmation, packing, delivery, or cancellation."
            : "Your reserved orders."
        }
        icon="orders"
      >
        <div className="mb-3 grid gap-3 rounded-2xl border border-slate-200 bg-white p-3 md:grid-cols-2 xl:grid-cols-[1.2fr_1fr_1fr_0.65fr]">
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            Search orders
          <div className="relative w-full">
            <Search
              size={16}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              type="text"
              placeholder="Search orders..."
              value={orderSearch}
              onChange={(e) => setOrderSearch(e.target.value)}
              className="h-[42px] w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-4 text-sm shadow-sm focus:border-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          </div>
          </label>

          <label className="grid min-w-0 gap-1 text-xs font-semibold text-slate-600">
            Dealer / Created by
            <Select
              isClearable
              isSearchable
              placeholder="All dealers"
              value={dealerFilter}
              options={(orderFilterOptions.dealers || []).map((dealer) => ({
                value: String(dealer.id),
                label: `${dealer.name} (${formatNumber(dealer.order_count)})`,
                description: [dealer.role, dealer.email].filter(Boolean).join(" · "),
              }))}
              onChange={(option) => {
                setDealerFilter(option);
                setPartyFilter(null);
                setOrderPage(1);
              }}
              formatOptionLabel={(option) => (
                <div className="min-w-0">
                  <div className="truncate font-semibold">{option.label}</div>
                  {option.description ? <div className="truncate text-[11px] text-slate-400">{option.description}</div> : null}
                </div>
              )}
              styles={{
                control: (base, state) => ({
                  ...base,
                  minHeight: 42,
                  borderRadius: 12,
                  borderColor: state.isFocused ? "#818cf8" : "#cbd5e1",
                  boxShadow: state.isFocused ? "0 0 0 2px #e0e7ff" : "none",
                }),
                menuPortal: (base) => ({ ...base, zIndex: 9999 }),
              }}
              menuPortalTarget={document.body}
              menuPosition="fixed"
            />
          </label>

          <label className="grid min-w-0 gap-1 text-xs font-semibold text-slate-600">
            Party / Customer
            <Select
              isClearable
              isSearchable
              isDisabled={!dealerFilter}
              placeholder={dealerFilter ? "All parties for this dealer" : "Select dealer first"}
              value={partyFilter}
              options={(orderFilterOptions.parties || [])
                .filter((party) => String(party.dealer_id) === String(dealerFilter?.value))
                .map((party) => ({
                  value: party.key,
                  label: `${party.name} (${formatNumber(party.order_count)})`,
                  aliases: party.aliases || [],
                }))}
              onChange={(option) => {
                setPartyFilter(option);
                setOrderPage(1);
              }}
              formatOptionLabel={(option) => (
                <div className="min-w-0">
                  <div className="truncate font-semibold">{option.label}</div>
                  {option.aliases?.length > 1 ? (
                    <div className="truncate text-[11px] text-slate-400">
                      Also entered as: {option.aliases.filter((alias) => !option.label.startsWith(`${alias} (`)).join(", ")}
                    </div>
                  ) : null}
                </div>
              )}
              styles={{
                control: (base, state) => ({
                  ...base,
                  minHeight: 42,
                  borderRadius: 12,
                  borderColor: state.isFocused ? "#818cf8" : "#cbd5e1",
                  boxShadow: state.isFocused ? "0 0 0 2px #e0e7ff" : "none",
                }),
                menuPortal: (base) => ({ ...base, zIndex: 9999 }),
              }}
              menuPortalTarget={document.body}
              menuPosition="fixed"
            />
          </label>

          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            Order status
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setOrderPage(1);
              }}
              className="h-[42px] rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal shadow-sm outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            >
              <option value="ALL">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="CONFIRMED">Confirmed</option>
              <option value="PACKED">Packed</option>
              <option value="DELIVERED">Completed</option>
              <option value="CANCELLED">Cancelled</option>
              <option value="BOOKED">Converted to booking</option>
            </select>
          </label>
        </div>

        <div className="mb-4 grid gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-3 md:grid-cols-2 xl:grid-cols-5">
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            English date from
            <input
              type="date"
              value={orderDateFilters.date_from}
              onChange={(event) =>
                setOrderDateFilters((current) => ({
                  ...current,
                  date_from: event.target.value,
                }))
              }
              className="h-10 rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            English date to
            <input
              type="date"
              value={orderDateFilters.date_to}
              onChange={(event) =>
                setOrderDateFilters((current) => ({
                  ...current,
                  date_to: event.target.value,
                }))
              }
              className="h-10 rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            Nepali BS date from
            <input
              type="text"
              inputMode="numeric"
              maxLength={10}
              placeholder="2083-04-01"
              value={orderDateFilters.bs_date_from}
              onChange={(event) =>
                setOrderDateFilters((current) => ({
                  ...current,
                  bs_date_from: event.target.value,
                }))
              }
              className="h-10 rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            Nepali BS date to
            <input
              type="text"
              inputMode="numeric"
              maxLength={10}
              placeholder="2083-04-27"
              value={orderDateFilters.bs_date_to}
              onChange={(event) =>
                setOrderDateFilters((current) => ({
                  ...current,
                  bs_date_to: event.target.value,
                }))
              }
              className="h-10 rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            />
          </label>
          <label className="grid gap-1 text-xs font-semibold text-slate-600">
            Nepali fiscal year
            <select
              value={orderDateFilters.fiscal_year}
              onChange={(event) =>
                setOrderDateFilters((current) => ({
                  ...current,
                  fiscal_year: event.target.value,
                }))
              }
              className="h-10 rounded-xl border border-slate-300 bg-white px-3 text-sm font-normal text-slate-900 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-100"
            >
              <option value="">All fiscal years</option>
              {fiscalYears.map((year) => (
                <option key={year.id} value={year.code}>
                  {year.code}{year.status === "ACTIVE" ? " (active)" : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="flex gap-2 md:col-span-2 xl:col-span-5 xl:justify-end">
            <Button type="button" size="sm" variant="secondary" onClick={clearAllOrderFilters}>
              Clear all filters
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={clearOrderDateFilters}>
              Clear dates
            </Button>
            <Button type="button" size="sm" icon="search" onClick={applyOrderDateFilters}>
              Search dates
            </Button>
          </div>
        </div>

        <DataTable
          columns={[
            { key: "id", label: "ID", minWidth: 90, align: "center" },
            {
              key: "customer_details",
              label: "Customer Details",
              minWidth: 220,
              render: (row) => (
                <div className="min-w-0">
                  <strong>{row.customer_name || "-"}</strong>
                  <br />
                  <small style={{ color: "#666" }}>Phone: {row.customer_phone || "-"}</small>
                  <br />
                  <small style={{ color: "#666" }}>Address: {row.customer_address || "-"}</small>
                  <br />
                  <small style={{ color: "#666" }}>PAN: {row.pan_number || "-"}</small>
                  <br />
                  <small style={{ color: "#666" }}>Transport: {row.transport_name || "-"}</small>
                </div>
              ),
            },
            { key: "items", label: "Items by Warehouse DN", minWidth: 460, render: renderOrderItems },
            {
              key: "status",
              label: "Status",
              minWidth: 165,
              align: "center",
              render: (row) => {
                const displayStatus = row.status === "BOOKED" ? "BOOKED" : row.fulfillment_status || row.status;
                return (
                  <div className="space-y-1">
                    <StatusBadge tone={statusTone[displayStatus] || statusTone[row.status]}>
                      {displayStatus === "BOOKED" ? "Converted to booking" : displayStatus}
                    </StatusBadge>
                    {row.stock_booking_id && (
                      <p className="text-xs text-slate-600">
                        {row.stock_booking_deleted ? "Deleted booking" : "Booking"} #{row.stock_booking_id}
                      </p>
                    )}
                    {Number(row.warehouse_fulfillment_count || 0) > 0 ? (
                      <div className="text-xs text-slate-500">
                        {formatNumber(row.delivered_warehouse_count || 0)} of{" "}
                        {formatNumber(row.warehouse_fulfillment_count)} warehouses completed
                      </div>
                    ) : null}
                  </div>
                );
              },
            },
            {key: "notes", label: "Notes", minWidth: 165, render: (row) => row.notes || "-"},
            {
              key: "cancellation_reason",
              label: "Cancel Reason",
              minWidth: 190,
              render: (row) =>
                row.status === "CANCELLED" ? (
                  <div className="space-y-1">
                    <strong>
                      {cancellationLabel(row.cancellation_code)}
                    </strong>
                    <div className="text-xs text-slate-500">
                      {row.cancellation_reason || "-"}
                    </div>
                    {row.duplicate_of_order_id ? (
                      <div className="text-xs font-semibold text-indigo-600">
                        Original: Order #{row.duplicate_of_order_id}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  "-"
                ),
            },
            {
              key: "created_by_name",
              label: "Created By",
              minWidth: 165,
              align: "center",
              render: (row) => (
                <div className="space-y-1">
                  <div className="font-semibold text-slate-900">
                    {row.created_by_name || "-"}
                  </div>
                  {row.parent_dealer_id ? (
                    <div className="rounded-lg bg-indigo-50 px-2 py-1 text-xs text-indigo-700">
                      Parent: {row.parent_dealer_name || row.parent_dealer_email || `User #${row.parent_dealer_id}`}
                    </div>
                  ) : null}
                </div>
              ),
            },
            {
              key: "created_at",
              label: "Created",
              minWidth: 165,
              align: "center",
              render: (row) => {
                return (
                  <div className="flex flex-col">
                    <strong>{formatEnglishDate(row.created_at, { includeTime: false })}</strong>
                    <span className="text-xs text-slate-500">BS {formatNepaliDate(row.created_at)}</span>
                    <span className="text-xs text-slate-500">{formatTime(row.created_at)}</span>
                  </div>
                );
              },
            },
            canManageOrders
              ? {
                  key: "actions",
                  label: "Actions",
                  minWidth: 165,
                  align: "center",
                  render: (row) => {
                    const canPrint = PRINTABLE_DELIVERY_STATUSES.includes(row.status);
                    const canChangeStatus = ["PENDING", "CONFIRMED", "PACKED"].includes(row.status);
                    const converting = convertingOrderId === Number(row.id);
                    const hasFinalizedWarehouseQuantity = (
                      row.warehouse_fulfillments || []
                    ).some(
                      (fulfillment) =>
                        Number(fulfillment.delivered_pairs || 0) > 0 ||
                        Number(fulfillment.out_of_stock_pairs || 0) > 0
                    );

                    if (!canPrint && !canChangeStatus) return null;

                    return (
                      <div className="grid gap-1">
                        {canPrint ? (
                          <>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm"
                              title="Prepare one separate paper for each warehouse under the same DN"
                              onClick={() => printDeliveryNote(row)}
                            >
                              🖨️ DN
                            </Button>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm"
                              disabled={exportingDnOrderId === Number(row.id)}
                              onClick={() => exportDeliveryNoteExcel(row)}
                            >
                              {exportingDnOrderId === Number(row.id)
                                ? "Exporting DN..."
                                : "Export DN Excel"}
                            </Button>
                          </>
                        ) : null}

                        {canChangeStatus ? (
                          <>
                            {row.status === "PENDING" ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="h-auto min-h-9 whitespace-normal px-2 py-1.5 text-sm"
                                disabled={converting}
                                onClick={() => changeStatus(row.id, "CONFIRMED")}
                              >
                                Confirm
                              </Button>
                            ) : null}
                            {row.status === "PENDING" && row.created_by_role === "USER" && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="h-auto min-h-9 whitespace-normal px-2 py-1.5 text-sm"
                                disabled={convertingOrderId !== null}
                                onClick={() => convertOrderToBooking(row)}
                              >
                                {converting ? "Converting…" : "Convert to Booking"}
                              </Button>
                            )}
                            {row.status === "CONFIRMED" ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="h-auto min-h-9 whitespace-normal px-2 py-1.5 text-sm"
                                onClick={() => changeStatus(row.id, "PACKED")}
                              >
                                Pack
                              </Button>
                            ) : null}
                            {row.status === "PACKED" &&
                            Number(row.delivered_warehouse_count || 0) === 0 ? (
                              <div className="rounded-lg bg-indigo-50 px-2 py-1.5 text-xs font-semibold text-indigo-700">
                                Deliver from warehouse DNs.
                              </div>
                            ) : null}
                            {!hasFinalizedWarehouseQuantity ? (
                              <Button
                                size="sm"
                                variant="danger"
                                className="h-auto min-h-9 whitespace-normal px-2 py-1.5 text-sm"
                                disabled={converting}
                                onClick={() => openCancellation(row)}
                              >
                                Cancel
                              </Button>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    );
                  },
                }
              : null,
            {
              key: "confirmed_by_name",
              label: "Confirmed By / DN",
              minWidth: 230,
              align: "center",
              render: (row) => {
                const warehouseDeliveryNoteNumbers =
                  row.warehouse_delivery_note_numbers || [];
                const deliveryNoteNumber =
                  row.delivery_note_number ||
                  deliveryNoteNumbersByOrderId.get(Number(row.id)) ||
                  "-";
                const warehouseFulfillments = row.warehouse_fulfillments || [];
                const warehouseSlipsExpanded = expandedWarehouseOrders.has(
                  Number(row.id)
                );
                return (
                  <div className="space-y-1">
                    {row.confirmed_by_name || "-"}
                    <br />
                    <small className="font-semibold text-slate-600">
                      {row.delivery_note_number
                        ? `Master: ${deliveryNoteNumber}`
                        : warehouseDeliveryNoteNumbers.length
                          ? `DNs: ${warehouseDeliveryNoteNumbers.join(", ")}`
                          : "DNs: Not assigned"}
                    </small>
                    {(row.warehouse_fulfillments || []).some((item) => Number(item.billing_count || 0) > 0) ? (
                      <small className="block font-bold text-emerald-700">✓ Bill created</small>
                    ) : null}
                    {Number(row.delivery_note_print_count || 0) > 0 ? (
                      <small className="block font-semibold text-indigo-700">
                        Printed {Number(row.delivery_note_print_count)} {Number(row.delivery_note_print_count) === 1 ? "time" : "times"}
                      </small>
                    ) : null}
                    {canCorrectWarehouseSource &&
                    !row.delivery_note_number &&
                    !row.warehouse_dns_corrected &&
                    warehouseDeliveryNoteNumbers.length > 0 &&
                    warehouseFulfillments.every(
                      (fulfillment) =>
                        !["VOID", "REASSIGNED"].includes(fulfillment.status)
                    ) &&
                    row.status === "CONFIRMED" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm"
                        disabled={correctingDnOrderId === Number(row.id)}
                        onClick={() => correctWarehouseDeliveryNotes(row)}
                      >
                        {correctingDnOrderId === Number(row.id)
                          ? "Correcting DNs…"
                          : "Correct DNs"}
                      </Button>
                    ) : null}
                    {!row.delivery_note_number && !warehouseDeliveryNoteNumbers.length && ["CONFIRMED", "PACKED", "DELIVERED"].includes(row.status) ? (
                      <Button size="sm" variant="secondary" className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm" onClick={() => assignDeliveryNote(row)}>
                        Assign DN
                      </Button>
                    ) : null}
                    {warehouseFulfillments.length ? (
                      <>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                          onClick={() => toggleWarehouseSlips(Number(row.id))}
                        >
                          {warehouseSlipsExpanded ? "Hide" : "View"} warehouse slips ({warehouseFulfillments.length})
                        </Button>
                        {warehouseSlipsExpanded ? (
                          <div className="mt-2 grid min-w-[220px] gap-2 text-left">
                            {warehouseFulfillments.map((fulfillment) => {
                              const warehouseKey = `${row.id}:${fulfillment.warehouse_id}`;
                              const isDelivered = fulfillment.status === "DELIVERED";
                              const isDeliveredWithShortage =
                                fulfillment.status === "DELIVERED WITH SHORTAGE";
                              const isOutOfStock = fulfillment.status === "OUT OF STOCK";
                              const isCompleted =
                                isDelivered || isDeliveredWithShortage || isOutOfStock;
                              const isPartiallyDelivered = fulfillment.status === "PARTIALLY DELIVERED";
                              const isVoid = fulfillment.status === "VOID";
                              const isReassigned = fulfillment.status === "REASSIGNED";
                              const isInactive = isVoid || isReassigned;
                              const canUndoWarehouseDelivery =
                                canCorrectWarehouseSource &&
                                !isInactive &&
                                [
                                  "DELIVERED",
                                  "DELIVERED WITH SHORTAGE",
                                  "OUT OF STOCK",
                                  "PARTIALLY DELIVERED",
                                ].includes(fulfillment.status) &&
                                (Number(fulfillment.delivered_pairs || 0) > 0 ||
                                  Number(fulfillment.out_of_stock_pairs || 0) > 0);
                              const pendingWarehouseItems = (fulfillment.items || []).filter(
                                (item) => item.allocation_status === "PLANNED"
                              );
                              const productsChecked =
                                pendingWarehouseItems.length > 0 &&
                                pendingWarehouseItems.every(
                                  (item) => item.verified_at && item.verified_quantity !== null
                                );
                              const verifiedReadyPairs = pendingWarehouseItems.reduce(
                                (sum, item) => sum + Number(item.verified_quantity || 0),
                                0
                              );
                              const verifiedOutOfStockPairs = pendingWarehouseItems.reduce(
                                (sum, item) =>
                                  item.verification_status === "OUT_OF_STOCK"
                                    ? sum + Math.max(0, Number(item.quantity || 0) - Number(item.verified_quantity || 0))
                                    : sum,
                                0
                              );
                              return (
                                <div
                                  key={warehouseKey}
                                  className={`rounded-xl border p-2 ${
                                    isInactive
                                      ? "border-slate-300 bg-slate-100"
                                      : isCompleted
                                      ? "border-emerald-200 bg-emerald-50"
                                      : isPartiallyDelivered
                                        ? "border-sky-200 bg-sky-50"
                                        : "border-amber-200 bg-amber-50"
                                  }`}
                                >
                                  <div className="flex items-start justify-between gap-2">
                                    <div>
                                      <div className="font-bold text-slate-900">
                                        {fulfillment.warehouse_slip_number}
                                      </div>
                                      <div className="text-xs text-slate-600">
                                        {fulfillment.name}
                                      </div>
                                    </div>
                                    <StatusBadge tone={isDelivered ? "success" : isDeliveredWithShortage ? "warning" : isOutOfStock ? "danger" : isInactive ? "neutral" : isPartiallyDelivered ? "info" : "warning"}>
                                      {fulfillment.status}
                                    </StatusBadge>
                                  </div>
                                  <div className="mt-1 text-xs font-semibold text-slate-700">
                                    {formatNumber(fulfillment.cartons)} CTN / {formatNumber(fulfillment.pairs)} pairs
                                  </div>
                                  {Number(fulfillment.delivered_pairs || 0) > 0 ? (
                                    <Button
                                      size="sm"
                                      className="mt-2 h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                      onClick={() => navigate(`/warehouse-billing?order_id=${row.id}&warehouse_id=${fulfillment.warehouse_id}`)}
                                    >
                                      Create warehouse bill
                                    </Button>
                                  ) : null}
                                  {!isInactive && !isCompleted && pendingWarehouseItems.length > 0 ? (
                                    <Button
                                      size="sm"
                                      variant="secondary"
                                      className="mt-2 h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                      onClick={() =>
                                        printDeliveryNote(row, {
                                          existingOnly: true,
                                          warehouseId: fulfillment.warehouse_id,
                                        })
                                      }
                                    >
                                      🖨️ Print this remaining DN
                                    </Button>
                                  ) : null}
                                  {Number(fulfillment.delivered_pairs || 0) > 0 && !isCompleted ? (
                                    <div className="mt-1 text-xs text-sky-700">
                                      {formatNumber(fulfillment.delivered_pairs)} delivered · {formatNumber(fulfillment.pending_pairs)} pending
                                    </div>
                                  ) : null}
                                  {isReassigned ? (
                                    <div className="mt-1 text-xs font-semibold text-slate-600">
                                      Products moved to {(
                                        fulfillment.reassigned_to_delivery_note_numbers || []
                                      ).join(", ") || "another warehouse DN"}. No delivery action is available on this DN.
                                    </div>
                                  ) : isVoid ? (
                                    <div className="mt-1 text-xs font-semibold text-slate-600">
                                      Void — this delivery note is inactive.
                                    </div>
                                  ) : isCompleted ? (
                                    <>
                                      <div className={`mt-1 text-xs ${isDelivered ? "text-emerald-700" : "text-amber-800"}`}>
                                        {isOutOfStock
                                          ? `Closed without stock deduction · ${formatNumber(fulfillment.out_of_stock_pairs || 0)} pairs out of stock`
                                          : isDeliveredWithShortage
                                            ? `Available products delivered · ${formatNumber(fulfillment.out_of_stock_pairs || 0)} pairs closed as out of stock`
                                            : fulfillment.delivered_by_name
                                              ? `By ${fulfillment.delivered_by_name}`
                                              : "Delivered"}
                                        {fulfillment.delivered_at
                                          ? ` · ${formatEnglishDate(fulfillment.delivered_at)}`
                                          : ""}
                                      </div>
                                      {canUndoWarehouseDelivery ? (
                                        <Button
                                          size="sm"
                                          variant="danger"
                                          className="mt-2 h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                          disabled={reversingWarehouseKey === warehouseKey}
                                          onClick={() => undoWarehouseDelivery(row, fulfillment)}
                                        >
                                          {reversingWarehouseKey === warehouseKey
                                            ? "Reversing…"
                                            : "Undo warehouse delivery"}
                                        </Button>
                                      ) : null}
                                    </>
                                  ) : canManageOrders && row.status === "PACKED" ? (
                                    <div className="mt-2 grid gap-1.5">
                                      <Button
                                        size="sm"
                                        variant="secondary"
                                        className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                        disabled={verifyingWarehouseKey === warehouseKey}
                                        onClick={() => checkWarehouseProducts(row, fulfillment)}
                                      >
                                        {verifyingWarehouseKey === warehouseKey
                                          ? "Saving check…"
                                          : productsChecked
                                            ? "Recheck products"
                                            : "Check products"}
                                      </Button>
                                      <Button
                                        size="sm"
                                        icon="check"
                                        className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                        disabled={
                                          deliveringWarehouseKey === warehouseKey ||
                                          !productsChecked ||
                                          (verifiedReadyPairs <= 0 && verifiedOutOfStockPairs <= 0)
                                        }
                                        onClick={() => deliverWarehouse(row, fulfillment)}
                                      >
                                        {deliveringWarehouseKey === warehouseKey
                                          ? "Delivering…"
                                          : productsChecked && verifiedReadyPairs > 0
                                            ? `Deliver ${formatNumber(verifiedReadyPairs)} verified pairs`
                                            : productsChecked && verifiedOutOfStockPairs > 0
                                              ? "Close out-of-stock DN"
                                            : "Deliver verified products"}
                                      </Button>
                                      {isPartiallyDelivered && canUndoWarehouseDelivery ? (
                                        <Button
                                          size="sm"
                                          variant="danger"
                                          className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                                          disabled={reversingWarehouseKey === warehouseKey}
                                          onClick={() => undoWarehouseDelivery(row, fulfillment)}
                                        >
                                          {reversingWarehouseKey === warehouseKey
                                            ? "Reversing…"
                                            : "Undo delivered quantities"}
                                        </Button>
                                      ) : null}
                                    </div>
                                  ) : (
                                    <div className="mt-1 text-xs text-amber-700">
                                      {row.status === "PACKED"
                                        ? "Waiting for warehouse delivery."
                                        : "Waiting for packing."}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                );
              },
            },
            canManageOrders
              ? {
                  key: "order_edits",
                  label: "Order Edits",
                  minWidth: 155,
                  align: "center",
                  render: (row) => {
                    if (!canCorrectOrders) return <span className="text-slate-400">-</span>;
                    if (row.status === "CANCELLED" && canRestoreCancelledOrders) {
                      return (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm"
                          disabled={restoringOrderId === Number(row.id)}
                          onClick={() => restoreCancelledOrder(row)}
                        >
                          {restoringOrderId === Number(row.id)
                            ? "Restoring…"
                            : "Restore cancelled order"}
                        </Button>
                      );
                    }
                    if (row.status === "PACKED") {
                      if ((row.warehouse_fulfillments || []).some(
                        (fulfillment) => Number(fulfillment.delivered_pairs || 0) > 0
                      )) {
                        return (
                          <div className="grid gap-1.5">
                            <span className="text-xs font-semibold text-slate-500">
                              Locked after partial delivery
                            </span>
                            <Button
                              size="sm"
                              variant="secondary"
                              className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                              onClick={() => openLockedOrderDetails(row)}
                            >
                              View details
                            </Button>
                          </div>
                        );
                      }
                      return (
                        <Button size="sm" variant="secondary" className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm" onClick={() => reopenPacking(row)}>
                          Reopen packing
                        </Button>
                      );
                    }
                    if (row.status === "CONFIRMED") {
                      return (
                        <div className="grid gap-1">
                          <Button size="sm" variant="secondary" className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm" onClick={() => undoConfirmation(row)}>
                            Undo confirmation
                          </Button>
                          <Button size="sm" variant="secondary" className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm" onClick={() => openCorrection(row)}>
                            Correct CTN
                          </Button>
                        </div>
                      );
                    }
                    if (row.status === "PENDING") {
                      return (
                        <Button size="sm" variant="secondary" className="h-auto min-h-9 w-full whitespace-normal px-2 py-1.5 text-sm" onClick={() => openCorrection(row)}>
                          Correct CTN
                        </Button>
                      );
                    }
                    return (
                      <div className="grid gap-1.5">
                        <span className="text-xs font-semibold text-slate-400">Locked</span>
                        <Button
                          size="sm"
                          variant="secondary"
                          className="h-auto min-h-8 w-full whitespace-normal px-2 py-1 text-xs"
                          onClick={() => openLockedOrderDetails(row)}
                        >
                          View details
                        </Button>
                      </div>
                    );
                  },
                }
              : null,
          ].filter(Boolean)}
          rows={filteredOrders}
          showToolbar={false}
          wrapCells
          responsiveScroll
          density="comfortable"
          minTableWidth={canManageOrders ? 1885 : 1410}
          serverPagination={{
            ...orderPagination,
            onPageChange: setOrderPage,
          }}
        />
      </SectionCard>

      {lockedOrderDetails ? (
        <div
          className="fixed inset-0 z-[85] flex items-center justify-center bg-slate-950/60 p-3 backdrop-blur-sm sm:p-5"
          onMouseDown={() => setLockedOrderDetails(null)}
        >
          <div
            className="max-h-[94vh] w-full max-w-6xl overflow-y-auto rounded-2xl bg-white shadow-2xl"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-slate-200 bg-white/95 px-5 py-4 backdrop-blur sm:px-6">
              <div>
                <h2 className="text-lg font-bold text-slate-950">
                  Order #{lockedOrderDetails.id} delivery details
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  {lockedOrderDetails.customer_name || "Customer"} · Current status: {lockedOrderDetails.fulfillment_status || lockedOrderDetails.status}
                </p>
              </div>
              <Button type="button" variant="secondary" size="sm" onClick={() => setLockedOrderDetails(null)}>
                Close
              </Button>
            </div>

            <div className="space-y-6 p-5 sm:p-6">
              <section>
                <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-slate-950">Warehouse and product details</h3>
                    <p className="text-sm text-slate-500">
                      Delivered stock is locked for audit safety. Pending products remain visible below.
                    </p>
                  </div>
                  <span className="text-xs font-semibold text-slate-500">
                    {formatNumber((lockedOrderDetails.warehouse_fulfillments || []).length)} warehouse DNs
                  </span>
                </div>

                <div className="grid gap-4 xl:grid-cols-2">
                  {(lockedOrderDetails.warehouse_fulfillments || []).map((fulfillment) => {
                    const fulfillmentTone = ["DELIVERED"].includes(fulfillment.status)
                      ? "success"
                      : ["DELIVERED WITH SHORTAGE", "PARTIALLY DELIVERED"].includes(fulfillment.status)
                        ? "warning"
                        : ["OUT OF STOCK"].includes(fulfillment.status)
                          ? "danger"
                          : "neutral";
                    return (
                      <article key={`${lockedOrderDetails.id}:${fulfillment.warehouse_id}`} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                        <header className="flex flex-wrap items-start justify-between gap-3 bg-slate-50 px-4 py-3">
                          <div>
                            <p className="font-bold text-slate-950">{fulfillment.warehouse_slip_number}</p>
                            <p className="text-xs text-slate-500">{fulfillment.name}</p>
                          </div>
                          <StatusBadge tone={fulfillmentTone}>{fulfillment.status}</StatusBadge>
                        </header>

                        <div className="grid grid-cols-2 gap-2 border-y border-slate-200 px-4 py-3 text-xs sm:grid-cols-4">
                          <div><span className="block text-slate-400">Allocated</span><strong>{formatNumber(fulfillment.pairs)} pairs</strong></div>
                          <div><span className="block text-slate-400">CTN</span><strong>{formatNumber(fulfillment.cartons)}</strong></div>
                          <div><span className="block text-slate-400">Delivered</span><strong className="text-emerald-700">{formatNumber(fulfillment.delivered_pairs || 0)}</strong></div>
                          <div><span className="block text-slate-400">Pending / OOS</span><strong>{formatNumber(fulfillment.pending_pairs || 0)} / {formatNumber(fulfillment.out_of_stock_pairs || 0)}</strong></div>
                        </div>

                        {fulfillment.delivered_by_name || fulfillment.delivered_at ? (
                          <div className="bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
                            {fulfillment.delivered_by_name ? `Delivered by ${fulfillment.delivered_by_name}` : "Delivered"}
                            {fulfillment.delivered_at
                              ? ` · ${formatEnglishDate(fulfillment.delivered_at, { includeTime: false })} ${formatTime(fulfillment.delivered_at)}`
                              : ""}
                          </div>
                        ) : null}

                        <div className="divide-y divide-slate-100">
                          {(fulfillment.items || []).map((item) => {
                            const itemStatus = String(item.allocation_status || "PLANNED").toUpperCase();
                            const itemTone = itemStatus === "DEDUCTED"
                              ? "success"
                              : itemStatus === "OUT_OF_STOCK"
                                ? "danger"
                                : itemStatus === "PLANNED"
                                  ? "warning"
                                  : "neutral";
                            const itemStatusLabel = itemStatus === "DEDUCTED" ? "DELIVERED" : itemStatus;
                            return (
                              <div key={item.allocation_id} className="px-4 py-3 text-sm">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div>
                                    <p className="font-semibold text-slate-900">{item.article_code || item.product_name}</p>
                                    <p className="text-xs text-slate-500">{[item.color, item.size].filter(Boolean).join(" · ") || item.product_name}</p>
                                  </div>
                                  <StatusBadge tone={itemTone}>{itemStatusLabel}</StatusBadge>
                                </div>
                                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                                  <span>Allocated: <strong>{formatNumber(item.quantity)} pairs</strong></span>
                                  <span>Physically found: <strong>{item.verified_quantity === null ? "Not checked" : `${formatNumber(item.verified_quantity)} pairs`}</strong></span>
                                  {item.verification_status ? <span>Check: <strong>{String(item.verification_status).replace(/_/g, " ")}</strong></span> : null}
                                </div>
                                {item.verification_note ? (
                                  <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
                                    Note: {item.verification_note}
                                  </p>
                                ) : null}
                              </div>
                            );
                          })}
                          {!(fulfillment.items || []).length ? (
                            <p className="px-4 py-4 text-sm text-slate-500">No active product allocations remain on this DN.</p>
                          ) : null}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>

              <section>
                <h3 className="font-bold text-slate-950">Order and warehouse history</h3>
                <p className="mb-3 text-sm text-slate-500">Newest activity appears first.</p>
                {loadingLockedOrderHistory ? (
                  <div className="rounded-xl border border-slate-200 p-6 text-center text-sm text-slate-500">Loading history…</div>
                ) : lockedOrderHistory.length ? (
                  <div className="overflow-hidden rounded-xl border border-slate-200">
                    <div className="divide-y divide-slate-100">
                      {lockedOrderHistory.map((log) => {
                        const metadata = log.metadata && typeof log.metadata === "object" ? log.metadata : {};
                        return (
                          <div key={log.id} className="grid gap-2 px-4 py-3 md:grid-cols-[150px_150px_1fr]">
                            <div className="text-xs text-slate-500">
                              <strong className="block text-slate-700">{formatEnglishDate(log.created_at, { includeTime: false })}</strong>
                              {formatTime(log.created_at)}
                            </div>
                            <div className="text-xs">
                              <strong className="block text-slate-800">{log.user_name || "Unknown user"}</strong>
                              <span className="text-slate-500">{log.user_role || "-"}</span>
                            </div>
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <StatusBadge tone={String(log.action_type).toUpperCase() === "DELIVERED" ? "success" : String(log.action_type).toUpperCase() === "REVERSED" ? "danger" : "neutral"}>
                                  {String(log.action_type || "Activity").replace(/_/g, " ")}
                                </StatusBadge>
                                {metadata.warehouse_name ? <span className="text-xs font-semibold text-indigo-700">{metadata.warehouse_name}</span> : null}
                              </div>
                              <p className="mt-1 text-sm text-slate-700">{log.description || "-"}</p>
                              {metadata.reason ? <p className="mt-1 text-xs text-amber-800">Reason: {metadata.reason}</p> : null}
                              <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-500">
                                {metadata.delivered_pairs !== undefined ? <span>Delivered: {formatNumber(metadata.delivered_pairs)} pairs</span> : null}
                                {metadata.out_of_stock_pairs !== undefined ? <span>Out of stock: {formatNumber(metadata.out_of_stock_pairs)} pairs</span> : null}
                                {metadata.restored_pairs !== undefined ? <span>Restored: {formatNumber(metadata.restored_pairs)} pairs</span> : null}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border border-slate-200 p-6 text-center text-sm text-slate-500">
                    No activity history was found for this order.
                  </div>
                )}
              </section>
            </div>
          </div>
        </div>
      ) : null}

      {cancelOrder ? (
        <div
          className="fixed inset-0 z-[75] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
          onMouseDown={() => !savingCancellation && setCancelOrder(null)}
        >
          <form
            onSubmit={submitCancellation}
            onMouseDown={(event) => event.stopPropagation()}
            className="w-full max-w-lg space-y-5 rounded-2xl bg-white p-6 shadow-2xl"
          >
            <div>
              <h2 className="text-lg font-bold text-slate-950">
                Cancel Order #{cancelOrder.id}
              </h2>
              <p className="text-sm text-slate-500">
                Select the correct category so duplicate orders do not reduce
                product or dealer performance.
              </p>
            </div>

            <Field label="Cancellation category">
              <SelectInput
                value={cancellationCode}
                onChange={(event) => {
                  setCancellationCode(event.target.value);
                  if (event.target.value !== "DUPLICATE_ORDER") {
                    setDuplicateOfOrderId("");
                  }
                }}
              >
                {CANCELLATION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </Field>

            {cancellationCode === "DUPLICATE_ORDER" ? (
              <Field
                label="Original order number (optional)"
                hint="Enter the order that should remain active. The duplicate order will link to it for audit history."
              >
                <TextInput
                  type="number"
                  min="1"
                  step="1"
                  value={duplicateOfOrderId}
                  onChange={(event) => setDuplicateOfOrderId(event.target.value)}
                  placeholder="For example: 351"
                />
              </Field>
            ) : null}

            <Field
              label="Additional note"
              hint="Optional unless the category needs more explanation."
            >
              <TextAreaInput
                value={cancellationReason}
                onChange={(event) => setCancellationReason(event.target.value)}
                placeholder="Explain what happened"
              />
            </Field>

            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={savingCancellation}
                onClick={() => setCancelOrder(null)}
              >
                Keep order
              </Button>
              <Button
                type="submit"
                variant="danger"
                disabled={savingCancellation}
              >
                {savingCancellation ? "Cancelling..." : "Cancel order"}
              </Button>
            </div>
          </form>
        </div>
      ) : null}

      {correctionOrder ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm" onMouseDown={() => !savingCorrection && closeCorrection()}>
          <form onSubmit={saveCorrection} onMouseDown={(event) => event.stopPropagation()} className="max-h-[90vh] w-full max-w-3xl space-y-5 overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
            <div>
              <h2 className="text-lg font-bold text-slate-950">
                {correctionWarehouse
                  ? `Correct ${correctionWarehouse.warehouse_slip_number}`
                  : `Correct Order #${correctionOrder.id}`}
              </h2>
              <p className="text-sm text-slate-500">
                {correctionWarehouse
                  ? "Change either CTN or exact pairs for this still-pending DN. The two values update together. Other delivered warehouse DNs will not be changed. Reprint this DN after saving."
                  : "Only whole cartons are allowed. Reserved pairs update automatically when you save."}
              </p>
            </div>

            <div className="space-y-3">
              {correctionItems.map((item, index) => {
                const selected = availabilityById.get(String(item.finished_good_id));
                const pairsPerCarton = Number(
                  item.pairs_per_carton || selected?.inner_boxes_per_outer_box || 0
                );
                const pairs = correctionWarehouse
                  ? Number(item.pair_qty || 0)
                  : Number(item.carton_qty || 0) * pairsPerCarton;
                return (
                  <div key={`${item.finished_good_id}-${index}`} className={`grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 ${correctionWarehouse ? "md:grid-cols-[2fr_0.7fr_0.8fr_1fr]" : "md:grid-cols-[2fr_0.7fr_1fr_auto]"}`}>
                    {correctionWarehouse ? (
                      <div className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm">
                        <strong className="block text-slate-900">
                          {item.article_code || item.product_name || "Product"}
                        </strong>
                        <span className="text-xs text-slate-500">
                          {item.color || "No color"} · {formatNumber(pairsPerCarton)} pairs/CTN
                        </span>
                      </div>
                    ) : (
                      <Select
                        options={availability.filter((product) => Number(product.inner_boxes_per_outer_box) > 0).map((product) => ({ value: String(product.id), label: `${product.article_code || product.name} · ${product.color || "No color"}` }))}
                        value={selected ? { value: String(selected.id), label: `${selected.article_code || selected.name} · ${selected.color || "No color"}` } : null}
                        onChange={(option) => setCorrectionItems((current) => current.map((row, rowIndex) => rowIndex === index ? { ...row, finished_good_id: option?.value || "" } : row))}
                        placeholder="Select product"
                        menuPortalTarget={document.body}
                        menuPosition="fixed"
                        styles={{ menuPortal: (base) => ({ ...base, zIndex: 9999 }), control: (base) => ({ ...base, minHeight: "42px", borderRadius: "12px" }) }}
                      />
                    )}
                    <Field label="CTN">
                      <TextInput
                        type="number"
                        min={correctionWarehouse ? "0.0001" : "1"}
                        step={correctionWarehouse ? "any" : "1"}
                        required
                        value={item.carton_qty}
                        onChange={(event) => {
                          const cartonValue = event.target.value;
                          setCorrectionItems((current) =>
                            current.map((row, rowIndex) =>
                              rowIndex === index
                                ? {
                                    ...row,
                                    carton_qty: cartonValue,
                                    ...(correctionWarehouse
                                      ? {
                                          pair_qty:
                                            cartonValue === ""
                                              ? ""
                                              : Number(cartonValue) * pairsPerCarton,
                                        }
                                      : {}),
                                  }
                                : row
                            )
                          );
                        }}
                      />
                    </Field>
                    {correctionWarehouse ? (
                      <Field label="Pairs">
                        <TextInput
                          type="number"
                          min="1"
                          step="1"
                          required
                          value={item.pair_qty}
                          onChange={(event) => {
                            const pairValue = event.target.value;
                            setCorrectionItems((current) =>
                              current.map((row, rowIndex) =>
                                rowIndex === index
                                  ? {
                                      ...row,
                                      pair_qty: pairValue,
                                      carton_qty:
                                        pairValue === "" || pairsPerCarton <= 0
                                          ? ""
                                          : Number(pairValue) / pairsPerCarton,
                                    }
                                  : row
                              )
                            );
                          }}
                        />
                      </Field>
                    ) : null}
                    <div className="flex flex-col justify-end rounded-xl bg-white px-3 py-2 text-sm">
                      <span className="text-xs text-slate-400">
                        {correctionWarehouse ? "Corrected quantity" : "Reserved pairs"}
                      </span>
                      <strong>{pairsPerCarton > 0 ? `${formatNumber(pairs)} pairs` : "Set CTN config"}</strong>
                    </div>
                    {!correctionWarehouse ? (
                      <div className="flex items-end">
                        <Button type="button" variant="danger" size="sm" disabled={correctionItems.length === 1} onClick={() => setCorrectionItems((current) => current.filter((_, rowIndex) => rowIndex !== index))}>Remove</Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {!correctionWarehouse ? (
              <Button type="button" variant="secondary" icon="plus" onClick={() => setCorrectionItems((current) => [...current, { finished_good_id: "", carton_qty: 1 }])}>Add product</Button>
            ) : null}

            <Field label="Correction reason">
              <TextInput required value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} placeholder="Explain why this order is being changed" />
            </Field>

            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" disabled={savingCorrection} onClick={closeCorrection}>Cancel</Button>
              <Button type="submit" disabled={savingCorrection || !correctionItems.length}>{savingCorrection ? "Saving..." : "Save correction"}</Button>
            </div>
          </form>
        </div>
      ) : null}

      {verificationWarehouse ? (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/55 p-4 backdrop-blur-sm"
          onMouseDown={() => !verifyingWarehouseKey && setVerificationWarehouse(null)}
        >
          <form
            onSubmit={submitWarehouseVerification}
            onMouseDown={(event) => event.stopPropagation()}
            className="max-h-[92vh] w-full max-w-6xl space-y-5 overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl"
          >
            <div>
              <h2 className="text-lg font-bold text-slate-950">
                Verify {verificationWarehouse.fulfillment.warehouse_slip_number}
              </h2>
              <p className="text-sm text-slate-500">
                Enter the quantity physically found and save the check. No stock will be deducted until you use the separate Deliver button.
              </p>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full min-w-[940px] border-collapse text-sm">
                <thead>
                  <tr className="bg-slate-100 text-left text-xs font-bold uppercase tracking-wide text-slate-600">
                    <th className="w-14 border-b border-r border-slate-200 px-3 py-3 text-center">S.N.</th>
                    <th className="min-w-[230px] border-b border-r border-slate-200 px-3 py-3">Product</th>
                    <th className="w-28 border-b border-r border-slate-200 px-3 py-3 text-center">Planned</th>
                    <th className="w-32 border-b border-r border-slate-200 px-3 py-3 text-center">Found</th>
                    <th className="min-w-[240px] border-b border-r border-slate-200 px-3 py-3">Remaining action</th>
                    <th className="min-w-[210px] border-b border-slate-200 px-3 py-3">Warehouse note</th>
                  </tr>
                </thead>
                <tbody>
                  {verificationItems.map((item, index) => {
                    const planned = Number(item.quantity || 0);
                    const found = Number(item.deliver_quantity || 0);
                    const remaining = Math.max(0, planned - found);
                    return (
                      <tr key={item.allocation_id} className="align-middle odd:bg-white even:bg-slate-50/70">
                        <td className="border-b border-r border-slate-200 px-3 py-3 text-center font-bold text-slate-700">
                          {index + 1}
                        </td>
                        <td className="border-b border-r border-slate-200 px-3 py-3">
                          <div className="font-bold text-slate-950">
                            {item.article_code || item.product_name}
                          </div>
                          <div className="mt-0.5 text-xs text-slate-500">
                            {[item.product_name, item.color, item.size].filter(Boolean).join(" · ")}
                          </div>
                        </td>
                        <td className="border-b border-r border-slate-200 px-3 py-3 text-center font-semibold text-slate-800">
                          {formatNumber(planned)} pairs
                        </td>
                        <td className="border-b border-r border-slate-200 px-3 py-3">
                          <TextInput
                            className="h-11 w-full min-w-[128px] rounded-lg px-3 py-2 text-center text-base font-semibold shadow-none"
                            aria-label={`Found pairs for ${item.article_code || item.product_name}`}
                            type="number"
                            min="0"
                            max={planned}
                            step="1"
                            required
                            value={item.deliver_quantity}
                            onChange={(event) =>
                              updateVerificationItem(item.allocation_id, "deliver_quantity", event.target.value)
                            }
                          />
                        </td>
                        <td className="border-b border-r border-slate-200 px-3 py-3">
                          <div className={`mb-1.5 text-xs font-semibold ${remaining > 0 ? "text-amber-700" : "text-emerald-700"}`}>
                            {remaining > 0 ? `${formatNumber(remaining)} pairs remaining` : "Complete"}
                          </div>
                          <SelectInput
                            className="rounded-lg px-3 py-2 text-sm shadow-none"
                            aria-label={`Remaining action for ${item.article_code || item.product_name}`}
                            value={remaining <= 0 ? "ALL_FOUND" : item.remainder_action}
                            onChange={(event) =>
                              selectVerificationAction(item.allocation_id, event.target.value)
                            }
                          >
                            <option value="ALL_FOUND">All found</option>
                            <option value="DELIVER_LATER">Deliver later</option>
                            <option value="NOT_FOUND">Not found — recheck later</option>
                            <option value="OUT_OF_STOCK">Close as out of stock</option>
                            <option value="FOUND_OTHER_WAREHOUSE">Found in another warehouse</option>
                          </SelectInput>
                          {remaining > 0 && item.remainder_action === "FOUND_OTHER_WAREHOUSE" ? (
                            <SelectInput
                              required
                              className="mt-2 rounded-lg px-3 py-2 text-sm shadow-none"
                              aria-label={`Destination warehouse for ${item.article_code || item.product_name}`}
                              value={item.target_warehouse_id}
                              onChange={(event) =>
                                updateVerificationItem(item.allocation_id, "target_warehouse_id", event.target.value)
                              }
                            >
                              <option value="">Select destination warehouse</option>
                              {warehouses
                                .filter(
                                  (warehouse) =>
                                    Number(warehouse.id) !== Number(verificationWarehouse.fulfillment.warehouse_id) &&
                                    Number(warehouse.is_active) !== 0
                                )
                                .map((warehouse) => (
                                  <option key={warehouse.id} value={warehouse.id}>
                                    {warehouse.name}
                                  </option>
                                ))}
                            </SelectInput>
                          ) : null}
                        </td>
                        <td className="border-b border-slate-200 px-3 py-3">
                          <TextInput
                            className="rounded-lg px-3 py-2 shadow-none"
                            aria-label={`Warehouse note for ${item.article_code || item.product_name}`}
                            value={item.note}
                            maxLength={500}
                            onChange={(event) =>
                              updateVerificationItem(item.allocation_id, "note", event.target.value)
                            }
                            placeholder="Optional note"
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Deliver later and Not found remain pending. Out of stock permanently closes the missing quantity without deducting stock, allowing the found products and warehouse DN to be completed. Use Out of stock only after confirming that the product will not be delivered later.
            </div>

            <div className="flex flex-wrap justify-between gap-2">
              <div>
                {canCorrectOrders &&
                Number(verificationWarehouse.fulfillment.delivered_pairs || 0) <= 0 &&
                Number(verificationWarehouse.fulfillment.out_of_stock_pairs || 0) <= 0 ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={Boolean(verifyingWarehouseKey)}
                    onClick={() =>
                      openPackedWarehouseCorrection(
                        verificationWarehouse.order,
                        verificationWarehouse.fulfillment
                      )
                    }
                  >
                    Reopen & change products
                  </Button>
                ) : null}
              </div>
              <div className="flex gap-2">
                <Button type="button" variant="secondary" disabled={Boolean(verifyingWarehouseKey)} onClick={() => setVerificationWarehouse(null)}>
                  Cancel
                </Button>
                <Button type="submit" icon="check" disabled={Boolean(verifyingWarehouseKey)}>
                  {verifyingWarehouseKey ? "Saving check…" : "Save product check"}
                </Button>
              </div>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
