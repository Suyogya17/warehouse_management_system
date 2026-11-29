import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, FileSpreadsheet, LayoutGrid, List, PackageCheck, Search, Upload } from "lucide-react";
import Button from "../components/Button";
import { Field, SelectInput, TextInput } from "../components/Field";
import SectionCard from "../components/SectionCard";
import StatusBadge from "../components/StatusBadge";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { api } from "../services/api";
import { formatDate, formatNumber } from "../utils/format";
import Select from "react-select";

const selectStyles = {
  control: (base) => ({
    ...base,
    minHeight: "44px",
    borderRadius: "12px",
    borderColor: "#d1d5db",
    boxShadow: "none",
  }),
  menuPortal: (base) => ({
    ...base,
    zIndex: 9999,
  }),
};

const boardColumns = [
  { key: "ORDERED", title: "Ordered", hint: "New slips" },
  { key: "SHIPPED", title: "Shipping", hint: "On the way" },
  { key: "AT_CUSTOMS", title: "Customs", hint: "Clearing" },
  { key: "DELIVERED", title: "Arrived", hint: "Delivered nearby" },
  { key: "REACHED_SITE", title: "At Site", hint: "Factory reached" },
  { key: "RECEIVED", title: "Checked", hint: "Verified only" },
];

const categoryOptions = ["Upper", "Sole", "Sole Powder", "Sole Foam", "Lace", "TPR", "Inner Box", "Outer Box"];
const OTHER_CATEGORY_VALUE = "__OTHER__";
const transportOptions = ["Sea", "Air", "Road", "Courier", "Hand Carry", "Other"];
const priceCurrencyOptions = ["RMB", "NPR"];

const statusTone = {
  ORDERED: "info",
  SHIPPED: "info",
  AT_CUSTOMS: "warning",
  DELIVERED: "success",
  REACHED_SITE: "success",
  RECEIVED: "success",
  CANCELLED: "danger",
};

const emptySlip = {
  order_number: "",
  sender_name: "",
  supplier_name: "",
  supplier_country: "",
  agent_name: "",
  shipping_method: "Sea",
  transport_company: "",
  tracking_number: "",
  loading_date: "",
  vehicle_no: "",
  vehicle_size: "",
  destination: "",
  ocean_company: "",
  order_date: new Date().toISOString().slice(0, 10),
  expected_delivery_date: "",
  container_number: "",
  material_name: "",
  raw_material_id: "",
  article_code: "",
  category: "",
  color: "",
  size: "",
  unit: "pcs",
  ordered_qty: "",
  notes: "",
};

const createSlipItem = (item = {}) => ({
  client_id: item.client_id || `item-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  id: item.id || "",
  raw_material_id: item.raw_material_id || "",
  material_name: item.material_name || "",
  article_code: item.article_code || "",
  category: item.category || "",
  color: item.color || "",
  size: item.size || "",
  unit: item.unit ?? "pcs",
  carton_qty: item.carton_qty ?? "",
  qty_per_carton: item.qty_per_carton ?? "",
  ordered_qty: item.ordered_qty ?? "",
  unit_price: item.unit_price ?? "",
  weight_per_carton_kg: item.weight_per_carton_kg ?? "",
  total_weight_kg: item.total_weight_kg ?? "",
  source_row: item.source_row ?? null,
  price_currency: item.price_currency || "RMB",
  creditor: item.creditor || "",
  received_qty: Number(item.received_qty || 0),
  damaged_qty: Number(item.damaged_qty || 0),
  short_qty: Number(item.short_qty || 0),
  notes: item.notes || "",
});

const compactDate = (value) => (value ? String(value).slice(0, 10) : "");
const label = (value = "") => String(value).replace(/_/g, " ");
const decimalNumberValue = (value) => {
  const cleaned = String(value || "").replace(/[^\d.]/g, "");
  const [first, ...rest] = cleaned.split(".");
  return rest.length ? `${first}.${rest.join("")}` : first;
};
const formatMoney = (amount, currency = "RMB") => `${currency || "RMB"} ${formatNumber(amount)}`;
const optionalNumber = (value) => value === "" || value == null ? null : Number(value);
const formatWeight = (value) => value == null || value === "" ? "—" : `${formatNumber(value)} kg`;
const importRowIssues = (item, requireUnit = true) => {
  const issues = [];
  if (!item.material_name.trim()) issues.push("material name");
  if (!Number.isFinite(Number(item.ordered_qty)) || Number(item.ordered_qty) <= 0) issues.push("quantity greater than zero");
  if (requireUnit && !item.unit.trim()) issues.push("unit");
  return issues;
};
const canKeepAsPackingNote = (item) =>
  item.source_row && item.material_name.trim() && item.ordered_qty !== "" &&
  Number(item.ordered_qty) === 0 && (Number(item.carton_qty) > 0 || Number(item.total_weight_kg) > 0);

const describePackingNote = (item) => [
  `Excel row ${item.source_row}: ${item.material_name}`,
  item.article_code && `model ${item.article_code}`,
  item.carton_qty !== "" && `${formatNumber(item.carton_qty)} CTN`,
  item.total_weight_kg !== "" && formatWeight(item.total_weight_kg),
  "zero material quantity",
  item.notes,
].filter(Boolean).join(" · ");
const VIEWING_ITEMS_PER_PAGE = 15;
const RECEIVED_ROWS_PER_PAGE = 15;
const SLIPS_PER_PAGE = 15;
const workspaceViews = [
  { key: "list", label: "Slips", icon: List },
  { key: "board", label: "Board", icon: LayoutGrid },
  { key: "received", label: "Received materials", icon: PackageCheck },
];
const inputPanel = "rounded-xl border border-slate-200 bg-white";
const tableHeader = "bg-slate-50 text-left text-xs font-semibold text-slate-600";

const firstItem = (order) => order.items?.[0] || {};
const firstContainer = (order) => order.containers?.[0] || {};

const getItemStockStatus = (item) => {
  const orderedQty = Number(item.ordered_qty || 0);
  const receivedQty = Number(item.received_qty || 0);

  if (orderedQty > 0 && receivedQty >= orderedQty) {
    return { label: "Received", tone: "success", remaining: 0 };
  }

  if (receivedQty > 0) {
    return {
      label: "Partially received",
      tone: "warning",
      remaining: Math.max(orderedQty - receivedQty, 0),
    };
  }

  return { label: "Not received", tone: "neutral", remaining: orderedQty };
};

const getStockEntryStatus = (order) => {
  const items = order.items || [];
  const orderedQty = items.reduce((sum, item) => sum + Number(item.ordered_qty || 0), 0);
  const receivedQty = items.reduce((sum, item) => sum + Number(item.received_qty || 0), 0);

  if (orderedQty > 0 && receivedQty >= orderedQty) {
    return { label: "Received", tone: "success", remaining: 0 };
  }

  if (receivedQty > 0) {
    return {
      label: "Partially received",
      tone: "warning",
      remaining: Math.max(orderedQty - receivedQty, 0),
    };
  }

  if (["DELIVERED", "REACHED_SITE", "RECEIVED"].includes(order.status)) {
    return { label: "Pending receipt", tone: "warning", remaining: orderedQty };
  }

  return { label: "Not received", tone: "neutral", remaining: orderedQty };
};

const orderToPayload = (order, status = order.status) => {
  const today = new Date().toISOString().slice(0, 10);

  return {
    order_number: order.order_number || "",
    supplier_name: order.supplier_name || "",
    supplier_country: order.supplier_country || "",
    sender_name: order.sender_name || "",
    agent_name: order.agent_name || "",
    shipping_method: order.shipping_method || "Sea",
    transport_company: order.transport_company || "",
    tracking_number: order.tracking_number || "",
    order_date: compactDate(order.order_date) || today,
    loading_date: compactDate(order.loading_date),
    expected_delivery_date: compactDate(order.expected_delivery_date),
    shipped_date: compactDate(order.shipped_date) || (status === "SHIPPED" ? today : ""),
    delivered_date: compactDate(order.delivered_date) || (status === "DELIVERED" ? today : ""),
    reached_site_date: compactDate(order.reached_site_date) || (status === "REACHED_SITE" ? today : ""),
    status,
    vehicle_no: order.vehicle_no || "",
    vehicle_size: order.vehicle_size || "",
    destination: order.destination || "",
    ocean_company: order.ocean_company || "",
    is_test: Number(order.is_test ?? 1) === 1,
    notes: order.notes || "",
    items: (order.items || []).map((item) => ({
      raw_material_id: item.raw_material_id || "",
      material_name: item.material_name || "",
      article_code: item.article_code || "",
      category: item.category || "",
      color: item.color || "",
      size: item.size || "",
      unit: item.unit || "pcs",
      carton_qty: Number(item.carton_qty || 0),
      qty_per_carton: Number(item.qty_per_carton || 0),
      ordered_qty: Number(item.ordered_qty || 0),
      unit_price: Number(item.unit_price || 0),
      weight_per_carton_kg: optionalNumber(item.weight_per_carton_kg),
      total_weight_kg: optionalNumber(item.total_weight_kg),
      price_currency: item.price_currency || "RMB",
      creditor: item.creditor || "",
      received_qty: Number(item.received_qty || 0),
      damaged_qty: Number(item.damaged_qty || 0),
      short_qty: Number(item.short_qty || 0),
      notes: item.notes || "",
    })),
    containers: (order.containers || []).map((container) => ({
      container_number: container.container_number || "",
      seal_number: container.seal_number || "",
      container_size: container.container_size || "",
      status:
        status === "SHIPPED"
          ? "SHIPPED"
          : status === "DELIVERED" || status === "REACHED_SITE" || status === "RECEIVED"
          ? "ARRIVED"
          : container.status || "PLANNED",
      departure_date: compactDate(container.departure_date),
      expected_arrival_date: compactDate(container.expected_arrival_date),
      actual_arrival_date: compactDate(container.actual_arrival_date) || (status === "DELIVERED" ? today : ""),
      notes: container.notes || "",
      items: (container.items || []).map((item) => ({
        material_name: item.material_name,
        quantity: Number(item.quantity || 0),
      })),
    })),
  };
};

export default function ImportTrackingPage() {
  const { token } = useAuth();
  const { showToast } = useToast();
  const canCreateImport = true;
  const canEditImport = true;
  const canDeleteImport = true;

  const [orders, setOrders] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [totalSlips, setTotalSlips] = useState(0);
  const [workspaceView, setWorkspaceView] = useState("list");
  const [slipsPage, setSlipsPage] = useState(1);
  const [filters, setFilters] = useState({ search: "", date_from: "", date_to: "", is_test: "0" });
  const [slip, setSlip] = useState(emptySlip);
  const [slipItems, setSlipItems] = useState([createSlipItem()]);
  const [editingId, setEditingId] = useState(null);
  const [showSlipForm, setShowSlipForm] = useState(false);
  const [expandedItemId, setExpandedItemId] = useState(null);
  const [draftStarted, setDraftStarted] = useState(false);
  const fileInputRef = useRef(null);
  const pageTopRef = useRef(null);
  const loadSequence = useRef(0);
  const [packingList, setPackingList] = useState(null);
  const [readingPackingList, setReadingPackingList] = useState(false);
  const [packingListError, setPackingListError] = useState("");
  const [savingSlip, setSavingSlip] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [loading, setLoading] = useState(true);
  const [draggingId, setDraggingId] = useState(null);
  const [viewingOrder, setViewingOrder] = useState(null);
  const [viewingItemsPage, setViewingItemsPage] = useState(1);
  const [receivedRowsPage, setReceivedRowsPage] = useState(1);
  const [receivingItemIds, setReceivingItemIds] = useState([]);
  const [customCategoryItems, setCustomCategoryItems] = useState({});
  const [splitModal, setSplitModal] = useState(null);
  const [splitRows, setSplitRows] = useState([]);
  const [addingSplitStockIds, setAddingSplitStockIds] = useState([]);
  const [savingSplits, setSavingSplits] = useState(false);

  const materialById = useMemo(
    () => new Map(materials.map((material) => [String(material.id), material])),
    [materials]
  );

  const materialOptions = useMemo(
    () =>
      materials.map((material) => ({
        value: String(material.id),
        label: [
          material.name,
          material.article_code ? `(${material.article_code})` : "",
          material.color ? `- ${material.color}` : "",
        ].filter(Boolean).join(" "),
      })),
    [materials]
  );

  const getSelectedMaterialOption = (rawMaterialId) =>
    materialOptions.find((option) => option.value === String(rawMaterialId || "")) || null;
  const getCategorySelectValue = (item) =>
    customCategoryItems[item.client_id] ? OTHER_CATEGORY_VALUE : item.category;

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    try {
      const [ordersResult, materialsResult] = await Promise.all([
        api.getImportOrders(token, { ...filters, is_test: "0", limit: 300 }),
        api.getRawMaterials(token),
      ]);

      if (sequence !== loadSequence.current) return;
      setOrders(ordersResult.data || []);
      setTotalSlips(Number(ordersResult.total ?? ordersResult.data?.length ?? 0));
      setMaterials(materialsResult.data || []);
    } catch (error) {
      if (sequence !== loadSequence.current) return;
      showToast({
        tone: "error",
        title: "Import tracking failed to load",
        message: error.message || "Could not load import tracking data.",
      });
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [filters, showToast, token]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    pageTopRef.current?.scrollIntoView({ block: "start" });
  }, [showSlipForm]);

  const groupedOrders = useMemo(() => {
    const groups = new Map(boardColumns.map((column) => [column.key, []]));

    (Array.isArray(orders) ? orders : []).forEach((order) => {
      const key = groups.has(order.status) ? order.status : "ORDERED";
      groups.get(key).push(order);
    });

    return groups;
  }, [orders]);

  const slipsPageCount = Math.max(1, Math.ceil(orders.length / SLIPS_PER_PAGE));
  const currentSlipsPage = Math.min(slipsPage, slipsPageCount);
  const visibleSlips = orders.slice((currentSlipsPage - 1) * SLIPS_PER_PAGE, currentSlipsPage * SLIPS_PER_PAGE);
  const changeFilter = (field, value) => {
    setSlipsPage(1);
    setReceivedRowsPage(1);
    setFilters((current) => ({ ...current, [field]: value }));
  };

  const receivedRows = useMemo(
    () =>
      orders.flatMap((order) =>
        (order.items || [])
          .filter((item) => Number(item.received_qty || 0) > 0)
          .map((item) => {
            const orderedQty = Number(item.ordered_qty || 0);
            const receivedQty = Number(item.received_qty || 0);
            const remainingQty = Math.max(orderedQty - receivedQty, 0);

            return {
              id: `${order.id}-${item.id}`,
              order_number: order.order_number,
              material_name: item.material_name,
              article_code: item.article_code,
              category: item.category,
              color: item.color,
              size: item.size || "",
              unit: item.unit || "",
              carton_qty: Number(item.carton_qty || 0),
              qty_per_carton: Number(item.qty_per_carton || 0),
              ordered_qty: orderedQty,
              unit_price: Number(item.unit_price || 0),
              price_currency: item.price_currency || "RMB",
              total_price: orderedQty * Number(item.unit_price || 0),
              creditor: item.creditor || "",
              notes: item.notes || "",
              received_qty: receivedQty,
              damaged_qty: Number(item.damaged_qty || 0),
              short_qty: Number(item.short_qty || 0),
              remaining_qty: remainingQty,
              supplier_name: order.supplier_name,
              container_number: firstContainer(order).container_number || "-",
              status: remainingQty > 0 ? "Partially received" : "Received",
            };
          })
      ),
    [orders]
  );

  const receivedPageCount = Math.max(1, Math.ceil(receivedRows.length / RECEIVED_ROWS_PER_PAGE));
  const receivedPage = Math.min(receivedRowsPage, receivedPageCount);
  const paginatedReceivedRows = receivedRows.slice(
    (receivedPage - 1) * RECEIVED_ROWS_PER_PAGE,
    receivedPage * RECEIVED_ROWS_PER_PAGE
  );

  const receivedPageNumbers = useMemo(() => {
    const pages = new Set([1, receivedPageCount]);
    for (let page = receivedPage - 2; page <= receivedPage + 2; page += 1) {
      if (page >= 1 && page <= receivedPageCount) pages.add(page);
    }
    return Array.from(pages).sort((a, b) => a - b);
  }, [receivedPage, receivedPageCount]);

  const viewingItems = viewingOrder?.items || [];
  const viewingPageCount = Math.max(1, Math.ceil(viewingItems.length / VIEWING_ITEMS_PER_PAGE));
  const viewingPage = Math.min(viewingItemsPage, viewingPageCount);
  const paginatedViewingItems = viewingItems.slice(
    (viewingPage - 1) * VIEWING_ITEMS_PER_PAGE,
    viewingPage * VIEWING_ITEMS_PER_PAGE
  );

  const viewingPageNumbers = useMemo(() => {
    const pages = new Set([1, viewingPageCount]);
    for (let page = viewingPage - 2; page <= viewingPage + 2; page += 1) {
      if (page >= 1 && page <= viewingPageCount) pages.add(page);
    }
    return Array.from(pages).sort((a, b) => a - b);
  }, [viewingPage, viewingPageCount]);
  const splitTotalQty = splitRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
  const splitMaxQty = splitModal
    ? Number(splitModal.item.received_qty || 0) > 0
      ? Number(splitModal.item.received_qty || 0)
      : Number(splitModal.item.ordered_qty || 0)
    : 0;
  const splitRemainingQty = Math.max(splitMaxQty - splitTotalQty, 0);
  const splitReceivedQty = Number(splitModal?.item?.received_qty || 0);
  const splitPostedQty = splitRows.reduce(
    (sum, row) => sum + (row.stock_added_at ? Number(row.quantity || 0) : 0),
    0
  );
  const splitReceivedAvailable = Math.max(splitReceivedQty - splitPostedQty, 0);
  const splitAllocationLocked = splitRows.some((row) => Boolean(row.stock_added_at));
  const packingNotes = packingList?.referenceItems ?? [];
  const packingRows = packingList ? [...slipItems, ...packingNotes] : [];
  const packingCartons = packingRows.reduce((sum, item) => sum + Number(item.carton_qty || 0), 0);
  const packingWeight = packingRows.reduce((sum, item) => sum + Number(item.total_weight_kg || 0), 0);
  const itemsToReview = slipItems.filter((item) => importRowIssues(item, Boolean(packingList)).length);
  const firstPackingIssue = itemsToReview[0];

  const openViewingOrder = (order) => {
    setViewingItemsPage(1);
    setViewingOrder(order);
  };

  const createSplitRow = (item = {}) => ({
    client_id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    id: item.id || null,
    raw_material_id: item.raw_material_id || null,
    raw_material_name: item.raw_material_name || "",
    raw_material_stock: Number(item.raw_material_stock || 0),
    stock_added_at: item.stock_added_at || null,
    stock_added_by_name: item.stock_added_by_name || "",
    product_article: item.product_article || "",
    product_name: item.product_name || "",
    color: item.color || "",
    size: item.size || "",
    quantity: item.quantity || "",
    note: item.note || "",
  });

  const openSplitModal = (order, item) => {
    const rows = item.splits?.length
      ? item.splits.map((split) => createSplitRow(split))
      : [createSplitRow({ color: item.color || "", size: item.size || "" })];

    setSplitModal({ order, item });
    setSplitRows(rows);
  };

  const updateSplitRow = (index, key, value) => {
    setSplitRows((current) =>
      current.map((row, rowIndex) => (rowIndex === index ? { ...row, [key]: value } : row))
    );
  };

  const addSplitRow = () => {
    setSplitRows((current) => [
      ...current,
      createSplitRow({
        color: splitModal?.item?.color || "",
        size: splitModal?.item?.size || "",
      }),
    ]);
  };

  const removeSplitRow = (index) => {
    setSplitRows((current) => (current.length > 1 ? current.filter((_, rowIndex) => rowIndex !== index) : current));
  };

  const saveSplitRows = async () => {
    if (!splitModal || !canEditImport) return;

    const total = splitRows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
    const maxQty = Number(splitModal.item.received_qty || 0) > 0
      ? Number(splitModal.item.received_qty || 0)
      : Number(splitModal.item.ordered_qty || 0);

    if (total > maxQty) {
      showToast({
        tone: "error",
        title: "Split total is too high",
        message: `Split quantity ${formatNumber(total)} is greater than ${formatNumber(maxQty)}.`,
      });
      return;
    }

    setSavingSplits(true);
    try {
      await api.updateImportItemSplits(
        splitModal.order.id,
        splitModal.item.id,
        {
          splits: splitRows
            .map((row) => ({
              product_article: row.product_article,
              product_name: row.product_name,
              color: row.color,
              size: row.size,
              quantity: Number(row.quantity || 0),
              note: row.note,
            }))
            .filter((row) => row.quantity > 0),
        },
        token
      );

      const refreshedOrder = await api.getImportOrder(splitModal.order.id, token);
      const refreshed = refreshedOrder.data;
      const refreshedItem = refreshed?.items?.find((item) => Number(item.id) === Number(splitModal.item.id));
      showToast({
        tone: "success",
        title: "Allocation saved",
        message: "The raw material allocation was saved. Stock has not changed.",
      });
      setViewingOrder(refreshed || null);
      setSplitModal(refreshedItem ? { order: refreshed, item: refreshedItem } : null);
      setSplitRows((refreshedItem?.splits || []).map((split) => createSplitRow(split)));
      await load();
    } catch (error) {
      showToast({
        tone: "error",
        title: "Split save failed",
        message: error.message || "Could not save this split.",
      });
    } finally {
      setSavingSplits(false);
    }
  };

  const addSplitStockToRawMaterial = async (row) => {
    if (!splitModal || !row.id || row.stock_added_at || addingSplitStockIds.includes(row.id)) return;
    const currentStock = Number(row.raw_material_stock || 0);
    const quantity = Number(row.quantity || 0);
    if (!window.confirm(
      `Add ${formatNumber(quantity)} ${splitModal.item.unit || "pairs"} to ${row.raw_material_name || row.product_name || "this raw material"}?\n\nCurrent stock: ${formatNumber(currentStock)}\nNew stock: ${formatNumber(currentStock + quantity)}\n\nThis can only be performed once.`
    )) return;
    setAddingSplitStockIds((current) => [...current, row.id]);
    try {
      const result = await api.addImportSplitToRawMaterial(
        splitModal.order.id,
        splitModal.item.id,
        row.id,
        token
      );
      const refreshedOrder = await api.getImportOrder(splitModal.order.id, token);
      const refreshed = refreshedOrder.data;
      const refreshedItem = refreshed?.items?.find((item) => Number(item.id) === Number(splitModal.item.id));
      setSplitModal(refreshedItem ? { order: refreshed, item: refreshedItem } : null);
      setSplitRows((refreshedItem?.splits || []).map((split) => createSplitRow(split)));
      showToast({
        tone: "success",
        title: "Added to stock",
        message: result.message || `${formatNumber(row.quantity)} added to raw material stock.`,
      });
      await load();
    } catch (error) {
      showToast({ tone: "error", title: "Stock was not added", message: error.message || "Could not add this split to raw material stock." });
    } finally {
      setAddingSplitStockIds((current) => current.filter((id) => Number(id) !== Number(row.id)));
    }
  };

  const updateSlip = (key, value) => {
    setSlip((current) => ({ ...current, [key]: value }));
  };

  const updateSlipItem = (index, key, value) => {
    setSlipItems((current) =>
      current.map((item, itemIndex) => {
        if (itemIndex !== index) return item;

        if (key === "raw_material_id") {
          const material = materialById.get(String(value));
          if (material?.category && !categoryOptions.includes(material.category)) {
            setCustomCategoryItems((categories) => ({ ...categories, [item.client_id]: true }));
          } else {
            setCustomCategoryItems((categories) => ({ ...categories, [item.client_id]: false }));
          }

          return {
            ...item,
            raw_material_id: value,
            material_name: material?.name || item.material_name,
            article_code: material?.article_code || item.article_code,
            category: material?.category || item.category,
            color: material?.color || item.color,
            unit: material?.unit || item.unit || "pcs",
          };
        }

        const nextItem = { ...item, [key]: value };
        if (["carton_qty", "qty_per_carton"].includes(key)) {
          const cartons = Number(nextItem.carton_qty || 0);
          const qtyPerCarton = Number(nextItem.qty_per_carton || 0);
          if (cartons > 0 && qtyPerCarton > 0) {
            nextItem.ordered_qty = String(cartons * qtyPerCarton);
          }
        }
        return nextItem;
      })
    );
  };

  const addSlipItem = () => {
    const item = createSlipItem();
    setSlipItems((current) => [...current, item]);
    revealItem(item);
  };

  const revealItem = (item) => {
    setExpandedItemId(item.client_id);
    requestAnimationFrame(() => document.getElementById(`packing-row-${item.client_id}`)?.scrollIntoView({ block: "nearest" }));
  };

  const removeSlipItem = (index) => {
    setSlipItems((current) => (current.length > 1 ? current.filter((_, itemIndex) => itemIndex !== index) : current));
  };

  const keepAsPackingNote = (item) => {
    if (slipItems.length < 2 || !canKeepAsPackingNote(item)) return;
    setSlipItems((current) => current.filter((row) => row.client_id !== item.client_id));
    setPackingList((current) => ({ ...current, referenceItems: [...(current.referenceItems ?? []), item] }));
  };

  const restorePackingNote = (item) => {
    setSlipItems((current) => {
      const next = [...current];
      const index = next.findIndex((row) => !row.source_row || row.source_row > item.source_row);
      next.splice(index === -1 ? next.length : index, 0, item);
      return next;
    });
    setPackingList((current) => ({
      ...current,
      referenceItems: current.referenceItems.filter((row) => row.client_id !== item.client_id),
    }));
  };

  const resetSlip = () => {
    setSlip(emptySlip);
    setSlipItems([createSlipItem()]);
    setEditingId(null);
    setShowSlipForm(false);
    setDraftStarted(false);
    setExpandedItemId(null);
    setCustomCategoryItems({});
    setPackingList(null);
    setPackingListError("");
    setSaveError("");
  };

  const importPackingList = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || readingPackingList || editingId || savingSlip) return;
    setDraftStarted(true);
    setShowSlipForm(true);
    setPackingListError("");
    setSaveError("");
    if (!/\.xlsx$/i.test(file.name) || file.size > 5 * 1024 * 1024) {
      setPackingListError("Choose an .xlsx packing list up to 5 MB.");
      return;
    }
    if ((packingList || slipItems.some((item) => item.material_name || item.ordered_qty)) &&
        !window.confirm("Replace the material rows in this draft with the Excel rows?")) return;

    setReadingPackingList(true);
    try {
      const bytes = await file.arrayBuffer();
      const signature = new Uint8Array(bytes.slice(0, 4));
      if (signature.join(",") !== "80,75,3,4") throw new Error("The file is not a valid .xlsx workbook.");
      const { parseImportPackingList } = await import("../utils/importPackingList");
      const { items, details, ...preview } = parseImportPackingList(bytes);
      const { notes, ...shipment } = details;
      const fieldsFromExcel = Object.fromEntries(Object.entries(shipment).filter(([, value]) => value || packingList));
      setSlip((current) => {
        const previousNotes = packingList
          ? current.notes.replace(packingList.details.notes, "").trim()
          : current.notes;
        return {
          ...current,
          ...fieldsFromExcel,
          order_date: packingList || current.order_date !== emptySlip.order_date ? current.order_date : "",
          notes: [previousNotes, notes].filter(Boolean).join("\n"),
        };
      });
      setSlipItems(items.map(createSlipItem));
      setExpandedItemId(null);
      setCustomCategoryItems({});
      setPackingList({ ...preview, details, fileName: file.name });
    } catch (error) {
      setPackingListError(error.message || "Could not read the packing list.");
    } finally {
      setReadingPackingList(false);
    }
  };

  const updateItemCategory = (index, value) => {
    const item = slipItems[index];
    if (!item) return;

    if (value === OTHER_CATEGORY_VALUE) {
      setCustomCategoryItems((current) => ({ ...current, [item.client_id]: true }));
      updateSlipItem(index, "category", categoryOptions.includes(item.category) ? "" : item.category);
      return;
    }

    setCustomCategoryItems((current) => ({ ...current, [item.client_id]: false }));
    updateSlipItem(index, "category", value);
  };

  const buildSlipPayload = () => {
    const items = slipItems
      .map((item) => ({
        raw_material_id: item.raw_material_id || null,
        material_name: item.material_name,
        article_code: item.article_code,
        category: item.category,
        color: item.color,
        size: item.size,
        unit: item.unit || "pcs",
        carton_qty: Number(item.carton_qty || 0),
        qty_per_carton: Number(item.qty_per_carton || 0),
        ordered_qty: Number(item.ordered_qty || 0),
        unit_price: Number(item.unit_price || 0),
        weight_per_carton_kg: optionalNumber(item.weight_per_carton_kg),
        total_weight_kg: optionalNumber(item.total_weight_kg),
        price_currency: item.price_currency || "RMB",
        creditor: item.creditor || "",
        received_qty: Number(item.received_qty || 0),
        damaged_qty: Number(item.damaged_qty || 0),
        short_qty: Number(item.short_qty || 0),
        notes: item.notes || "",
      }))
      .filter((item) => item.material_name && item.ordered_qty > 0);

    return {
      order_number: slip.order_number,
      supplier_name: slip.supplier_name,
      supplier_country: slip.supplier_country,
      sender_name: slip.sender_name,
      agent_name: slip.agent_name,
      shipping_method: slip.shipping_method,
      transport_company: slip.transport_company,
      tracking_number: slip.tracking_number,
      loading_date: slip.loading_date,
      vehicle_no: slip.vehicle_no,
      vehicle_size: slip.vehicle_size,
      destination: slip.destination,
      ocean_company: slip.ocean_company,
      order_date: slip.order_date,
      expected_delivery_date: slip.expected_delivery_date,
      status: "ORDERED",
      is_test: false,
      notes: [
        slip.notes,
        packingNotes.length ? ["Packing-only lines", ...packingNotes.map(describePackingNote)].join("\n") : "",
      ].filter(Boolean).join("\n\n"),
      items,
      containers: slip.container_number
        ? [
            {
              container_number: slip.container_number,
              status: "PLANNED",
              expected_arrival_date: slip.expected_delivery_date,
              items: items.map((item, itemIndex) => ({
                item_index: itemIndex,
                raw_material_id: item.raw_material_id,
                material_name: item.material_name,
                quantity: Number(item.ordered_qty || 0),
              })),
            },
          ]
        : [],
    };
  };

  const submitSlip = async (event) => {
    event.preventDefault();
    if (readingPackingList || savingSlip) return;

    if ((editingId && !canEditImport) || (!editingId && !canCreateImport)) {
      showToast({
        tone: "error",
        title: "Access denied",
        message: "You do not have permission to save import slips.",
      });
      return;
    }

    if (firstPackingIssue) {
      const row = firstPackingIssue.source_row ? `Excel row ${firstPackingIssue.source_row}` : "A material row";
      const nextStep = canKeepAsPackingNote(firstPackingIssue) && slipItems.length > 1 ? " You can also keep it as a packing note." : "";
      showToast({ tone: "error", title: `${row} needs review`, message: `Enter ${importRowIssues(firstPackingIssue, Boolean(packingList)).join(", ")}.${nextStep}` });
      revealItem(firstPackingIssue);
      return;
    }
    if (packingList?.declaredCartons != null &&
        Math.abs(packingCartons - packingList.declaredCartons) > 0.01 &&
        !window.confirm(`The form has ${formatNumber(packingCartons)} cartons and Excel declares ${formatNumber(packingList.declaredCartons)}. Save this difference?`)) return;

    setSavingSlip(true);
    setSaveError("");
    try {
      if (editingId) {
        const existing = orders.find((order) => Number(order.id) === Number(editingId));
        const payload = {
          ...orderToPayload(existing || {}, existing?.status || "ORDERED"),
          ...buildSlipPayload(),
          status: existing?.status || "ORDERED",
        };
        await api.updateImportOrder(editingId, payload, token);
        showToast({ tone: "success", title: "Order slip updated" });
      } else {
        await api.createImportOrder(buildSlipPayload(), token);
        showToast({ tone: "success", title: "Order slip created" });
      }

      resetSlip();
      await load();
    } catch (error) {
      setSaveError(error.message || "Could not save this order slip.");
    } finally {
      setSavingSlip(false);
    }
  };

  const editSlip = (order) => {
    if (!canEditImport || readingPackingList || savingSlip) return;
    if (Number(editingId) === Number(order.id)) {
      setShowSlipForm(true);
      return;
    }
    if (draftStarted && !window.confirm("Replace your open draft by editing this slip?")) return;

    const container = firstContainer(order);
    const items = (order.items?.length ? order.items : [firstItem(order)]).map((item) => createSlipItem(item));
    const customCategories = {};
    items.forEach((item) => {
      customCategories[item.client_id] = Boolean(item.category && !categoryOptions.includes(item.category));
    });

    setSlip({
      ...emptySlip,
      order_number: order.order_number || "",
      supplier_name: order.supplier_name || "",
      supplier_country: order.supplier_country || "",
      sender_name: order.sender_name || "",
      agent_name: order.agent_name || "",
      shipping_method: order.shipping_method || "Sea",
      transport_company: order.transport_company || "",
      tracking_number: order.tracking_number || "",
      loading_date: compactDate(order.loading_date),
      vehicle_no: order.vehicle_no || "",
      vehicle_size: order.vehicle_size || "",
      destination: order.destination || "",
      ocean_company: order.ocean_company || "",
      order_date: compactDate(order.order_date) || emptySlip.order_date,
      expected_delivery_date: compactDate(order.expected_delivery_date),
      container_number: container.container_number || "",
      notes: order.notes || "",
    });
    setSlipItems(items);
    setCustomCategoryItems(customCategories);
    setEditingId(order.id);
    setDraftStarted(true);
    setExpandedItemId(null);
    setPackingList(null);
    setPackingListError("");
    setSaveError("");
    setShowSlipForm(true);
  };

  const deleteSlip = async (order) => {
    if (!canDeleteImport) return;

    if (!window.confirm(`Delete ${order.order_number}?`)) return;

    try {
      await api.deleteImportOrder(order.id, token);
      showToast({ tone: "success", title: "Order slip deleted" });
      await load();
    } catch (error) {
      showToast({
        tone: "error",
        title: "Delete failed",
        message: error.message || "Could not delete this slip.",
      });
    }
  };

  const createMaterialFromSlip = async (order, item) => {
    if (!canEditImport) return;

    if (!item.id || item.raw_material_id) return;

    const isTest = Number(order.is_test ?? 1) === 1;
    const baseName = item.material_name || "this material";
    const materialName = isTest && !baseName.startsWith("[TEST]") ? `[TEST] ${baseName}` : baseName;
    const confirmed = window.confirm(
      `Create raw material "${materialName}" with quantity 0?\n\nThis will only register the material name. It will not add stock.`
    );

    if (!confirmed) return;

    try {
      const result = await api.createRawMaterialFromImportItem(order.id, item.id, token);
      showToast({
        tone: "success",
        title: result.data?.linked_existing ? "Material linked" : "Material created",
        message: result.message || `${materialName} is now linked to this slip.`,
      });
      setViewingOrder(null);
      await load();
    } catch (error) {
      showToast({
        tone: "error",
        title: "Material setup failed",
        message: error.message || "Could not create the raw material from this slip.",
      });
    }
  };

  const quickReceiveItem = async (order, item) => {
    if (!canEditImport) {
      showToast({
        tone: "error",
        title: "Access denied",
        message: "You do not have permission to receive import stock.",
      });
      return;
    }

    const qtyReceived = Math.max(Number(item.ordered_qty || 0) - Number(item.received_qty || 0), 0);
    if (!order || !item || qtyReceived <= 0 || receivingItemIds.includes(item.id)) return;

    setReceivingItemIds((current) => [...current, item.id]);
    try {
      const result = await api.receiveImportItemStock(
        order.id,
        item.id,
        {
          qty_received: qtyReceived,
          damaged_qty: 0,
          short_qty: 0,
          notes: "Quick received from slip item list",
        },
        token
      );

      const refreshedOrder = await api.getImportOrder(order.id, token);
      showToast({
        tone: "success",
        title: Number(order.is_test ?? 1) === 1 ? "Marked received" : "Receipt recorded",
        message: result.message || "Import slip receipt status updated.",
      });
      setViewingOrder(refreshedOrder.data || null);
      await load();
    } catch (error) {
      showToast({
        tone: "error",
        title: "Receive failed",
        message: error.message || "Could not receive this import slip.",
      });
    } finally {
      setReceivingItemIds((current) => current.filter((id) => id !== item.id));
    }
  };

  const moveOrder = async (orderId, nextStatus) => {
    if (!canEditImport) return;

    const order = orders.find((item) => Number(item.id) === Number(orderId));
    if (!order || order.status === nextStatus) return;

    const previousOrders = orders;
    setOrders((current) =>
      current.map((item) => (Number(item.id) === Number(orderId) ? { ...item, status: nextStatus } : item))
    );

    try {
      await api.updateImportOrder(order.id, orderToPayload(order, nextStatus), token);
      showToast({ tone: "success", title: `Moved to ${label(nextStatus)}` });
      await load();
    } catch (error) {
      setOrders(previousOrders);
      showToast({
        tone: "error",
        title: "Move failed",
        message: error.message || "Could not move this order slip.",
      });
    }
  };

  const buildExportRows = (exportOrders) =>
    exportOrders.flatMap((order) =>
      (order.items || []).map((item) => ({
        "Order No": order.order_number,
        Supplier: order.supplier_name,
        By: order.agent_name,
        "Transportation": order.shipping_method || "",
        "Loading Date": compactDate(order.loading_date),
        "Vehicle No": order.vehicle_no || "",
        "Vehicle Size": order.vehicle_size || "",
        Destination: order.destination || "",
        Ocean: order.ocean_company || "",
        Status: label(order.status),
        Material: item.material_name || "-",
        "Article Code": item.article_code || "",
        Category: item.category || "",
        Color: item.color || "",
        Size: item.size || "",
        CTN: Number(item.carton_qty || 0),
        "QTY/CTN": Number(item.qty_per_carton || 0),
        Quantity: Number(item.ordered_qty || 0),
        Unit: item.unit || "",
        Rate: Number(item.unit_price || 0),
        Currency: item.price_currency || "RMB",
        Amount: Number(item.ordered_qty || 0) * Number(item.unit_price || 0),
        "Weight per carton (kg)": optionalNumber(item.weight_per_carton_kg),
        "Total weight (kg)": optionalNumber(item.total_weight_kg),
        Creditor: item.creditor || "",
        Note: item.notes || "",
        Received: Number(item.received_qty || 0),
        Container: firstContainer(order).container_number || "-",
        "Order Date": compactDate(order.order_date),
        "Expected Date": compactDate(order.expected_delivery_date),
      }))
    );

  const exportWorkbook = async (exportOrders, sheetName, fileName) => {
    try {
      const XLSX = await import("xlsx");
      const worksheet = XLSX.utils.json_to_sheet(buildExportRows(exportOrders));
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
      XLSX.writeFile(workbook, fileName);
    } catch (error) {
      showToast({ tone: "error", title: "Excel export failed", message: error.message });
    }
  };

  const exportReport = () => exportWorkbook(orders, "Import Board", "import-tracking-board.xlsx");
  const exportOrderSlip = (order) => {
    const fileOrder = String(order.order_number || "import-slip").replace(/[^\w-]+/g, "-");
    return exportWorkbook([order], "Import Slip", `${fileOrder}-items.xlsx`);
  };

  const renderCard = (order) => {
    const items = order.items || [];
    const container = firstContainer(order);
    const receipt = getStockEntryStatus(order);
    const totalCartons = items.reduce((sum, item) => sum + Number(item.carton_qty || 0), 0);
    const unlinkedCount = items.filter((item) => !item.raw_material_id).length;
    const prices = items.reduce((totals, item) => {
      const currency = item.price_currency || "RMB";
      totals[currency] = (totals[currency] || 0) + Number(item.ordered_qty || 0) * Number(item.unit_price || 0);
      return totals;
    }, {});

    return (
      <article
        key={order.id}
        draggable={canEditImport}
        onDragStart={(event) => {
          if (!canEditImport) return;
          setDraggingId(order.id);
          event.dataTransfer.setData("text/plain", String(order.id));
        }}
        onDragEnd={() => setDraggingId(null)}
        className={`space-y-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm ${Number(draggingId) === Number(order.id) ? "opacity-60" : ""}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button type="button" onClick={() => openViewingOrder(order)} className="break-words rounded text-left text-sm font-semibold text-indigo-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">{order.order_number}</button>
            <p className="mt-0.5 break-words text-xs text-slate-600">{order.sender_name || order.supplier_name || "—"}</p>
          </div>
          <StatusBadge tone={receipt.tone}>{receipt.label}</StatusBadge>
        </div>
        <div className="space-y-1 text-xs text-slate-600">
          <p className="font-medium text-slate-800">{formatNumber(items.length)} materials · {formatNumber(totalCartons)} CTN</p>
          {order.destination && <p>{order.destination}{order.shipping_method && ` · ${order.shipping_method}`}</p>}
          {order.expected_delivery_date && <p>Expected {compactDate(order.expected_delivery_date)}</p>}
          {unlinkedCount > 0 && <p className="text-amber-800">{unlinkedCount} need a material link</p>}
        </div>
        <details className="text-xs text-slate-600">
          <summary className="cursor-pointer font-medium text-slate-700">Shipment details</summary>
          <div className="mt-2 space-y-1 break-words">
            {order.agent_name && <p>Handled by {order.agent_name}</p>}
            {order.vehicle_size && <p>Vehicle size {order.vehicle_size}</p>}
            {container.container_number && <p>Container {container.container_number}</p>}
            {Object.entries(prices).map(([currency, amount]) => <p key={currency}>{formatMoney(amount, currency)}</p>)}
          </div>
        </details>
        <div className="flex items-center gap-1 border-t border-slate-100 pt-2">
          <Button size="sm" variant="ghost" onClick={() => openViewingOrder(order)}>View materials</Button>
          <div className="ml-auto flex gap-1">
            {canEditImport && <Button variant="ghost" size="sm" icon="edit" iconOnly onClick={() => editSlip(order)}>Edit {order.order_number}</Button>}
            {canDeleteImport && <Button variant="ghost" size="sm" icon="delete" iconOnly onClick={() => deleteSlip(order)}>Delete {order.order_number}</Button>}
          </div>
        </div>
      </article>
    );
  };

  return (
    <div ref={pageTopRef} className="min-w-0 space-y-5">
      <input
        ref={fileInputRef}
        type="file"
        aria-label="Import packing list from Excel"
        accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        disabled={readingPackingList || savingSlip || Boolean(editingId)}
        onChange={importPackingList}
        hidden
      />
      <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4 border-b border-slate-200 pb-5">
        <div className="min-w-0">
          {showSlipForm && (
            <button
              type="button"
              disabled={readingPackingList || savingSlip}
              onClick={() => setShowSlipForm(false)}
              className="mb-3 inline-flex items-center gap-1.5 rounded text-sm font-medium text-indigo-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
            >
              <ArrowLeft size={16} aria-hidden="true" /> Import Tracking
            </button>
          )}
          <h1 className="text-2xl font-semibold tracking-tight text-slate-950 sm:text-3xl">
            {showSlipForm ? editingId ? `Edit ${slip.order_number || "slip"}` : "New import slip" : "Import Tracking"}
          </h1>
          {!showSlipForm && <p className="mt-1 text-sm text-slate-600">Manage packing lists, shipments, and material receipts.</p>}
        </div>
        {!showSlipForm && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" icon="download" onClick={exportReport} disabled={!orders.length}>Export Excel</Button>
            {canCreateImport && (
              <>
                <Button variant="secondary" icon="plus" onClick={() => { setDraftStarted(true); setShowSlipForm(true); }}>
                  {draftStarted ? "Resume draft" : "New import slip"}
                </Button>
                <Button onClick={() => fileInputRef.current?.click()} disabled={Boolean(editingId)}>
                  <Upload size={16} aria-hidden="true" /> Import Excel
                </Button>
              </>
            )}
          </div>
        )}
      </header>

      {showSlipForm && (
        <section aria-label={editingId ? "Edit import slip" : "New import slip"}>
          <form className="min-w-0 space-y-5" onSubmit={submitSlip}>
            {!editingId && (
              <div className={`${inputPanel} overflow-hidden`}>
                <div className="flex flex-wrap items-center justify-between gap-4 p-4 sm:px-5">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700">
                      <FileSpreadsheet size={21} aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="break-words text-sm font-semibold text-slate-900">
                        {packingList?.fileName || "Excel packing list"}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-600">
                        {readingPackingList ? "Reading workbook…" : packingList ? packingList.sheetName : "Auto-fill shipment details and materials from an .xlsx file."}
                      </p>
                    </div>
                  </div>
                  <Button variant="secondary" size="sm" disabled={readingPackingList || savingSlip} onClick={() => fileInputRef.current?.click()}>
                    {packingList ? "Replace workbook" : "Choose Excel file"}
                  </Button>
                </div>
                {packingListError && <p role="alert" className="border-t border-red-100 bg-red-50 px-5 py-3 text-sm text-red-800">{packingListError}</p>}
                {packingList && (
                  <>
                    <dl aria-label="Packing list totals" className="grid grid-cols-3 divide-x divide-slate-200 border-t border-slate-200 bg-slate-50">
                      <div className="min-w-0 px-3 py-3 sm:px-5">
                        <dt className="text-xs font-medium text-slate-600">Materials</dt>
                        <dd className="mt-1 font-semibold tabular-nums text-slate-900 sm:text-lg">{slipItems.length}</dd>
                        {packingNotes.length > 0 && <p className="text-xs text-slate-600">+ {packingNotes.length} packing-only</p>}
                      </div>
                      <div className="min-w-0 px-3 py-3 sm:px-5">
                        <dt className="text-xs font-medium text-slate-600">Cartons</dt>
                        <dd className="mt-1 font-semibold tabular-nums text-slate-900 sm:text-lg">{formatNumber(packingCartons)}</dd>
                        {packingList.declaredCartons != null && Math.abs(packingCartons - packingList.declaredCartons) > 0.01 && (
                          <p className="text-xs font-medium text-amber-800">Excel {formatNumber(packingList.declaredCartons)}</p>
                        )}
                      </div>
                      <div className="min-w-0 px-3 py-3 sm:px-5">
                        <dt className="text-xs font-medium text-slate-600">Weight</dt>
                        <dd className="mt-1 font-semibold tabular-nums text-slate-900 sm:text-lg">{formatWeight(packingWeight)}</dd>
                        {packingList.declaredWeight != null && Math.abs(packingWeight - packingList.declaredWeight) > 0.01 && (
                          <p className="text-xs font-medium text-amber-800">Excel {formatWeight(packingList.declaredWeight)}</p>
                        )}
                      </div>
                    </dl>
                    {packingList.warnings.length > 0 && (
                      <details className="border-t border-slate-200 px-5 py-3 text-sm text-amber-900">
                        <summary className="cursor-pointer font-medium">Excel checks ({packingList.warnings.length})</summary>
                        <ul className="mt-2 list-disc space-y-1 pl-4">
                          {packingList.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                        </ul>
                      </details>
                    )}
                  </>
                )}
              </div>
            )}
            <section className={inputPanel} aria-labelledby="import-shipment-heading">
              <h2 id="import-shipment-heading" className="border-b border-slate-200 px-4 py-3 text-base font-semibold text-slate-900 sm:px-5">Shipment details</h2>
              <div className="grid gap-4 p-4 sm:grid-cols-2 sm:px-5 xl:grid-cols-4">
                <Field label="Shipper">
                  <TextInput value={slip.sender_name} onChange={(event) => updateSlip("sender_name", event.target.value)} />
                </Field>
                <Field label="Supplier">
                  <TextInput value={slip.supplier_name} onChange={(event) => updateSlip("supplier_name", event.target.value)} />
                </Field>
                <Field label="Order date" hint={packingList && !slip.order_date ? "Enter the purchase order date." : undefined}>
                  <TextInput type="date" value={slip.order_date} onChange={(event) => updateSlip("order_date", event.target.value)} required />
                </Field>
                <Field label="Loading date">
                  <TextInput type="date" value={slip.loading_date} onChange={(event) => updateSlip("loading_date", event.target.value)} />
                </Field>
                <Field label="Transit / destination">
                  <TextInput value={slip.destination} onChange={(event) => updateSlip("destination", event.target.value)} />
                </Field>
                <Field label="Transport mode">
                  <SelectInput value={slip.shipping_method} onChange={(event) => updateSlip("shipping_method", event.target.value)}>
                    {transportOptions.map((option) => <option key={option} value={option}>{option}</option>)}
                  </SelectInput>
                </Field>
                <Field label="Vehicle no.">
                  <TextInput value={slip.vehicle_no} onChange={(event) => updateSlip("vehicle_no", event.target.value)} />
                </Field>
                <Field label="Vehicle size">
                  <TextInput value={slip.vehicle_size} onChange={(event) => updateSlip("vehicle_size", event.target.value)} placeholder="68 CBM" />
                </Field>
              </div>
              <details className="border-t border-slate-200 px-4 py-3 sm:px-5">
                <summary className="cursor-pointer text-sm font-medium text-slate-700">More shipment details and notes</summary>
                <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <Field label="Handled by">
                    <TextInput value={slip.agent_name} onChange={(event) => updateSlip("agent_name", event.target.value)} />
                  </Field>
                  <Field label="Supplier country / place">
                    <TextInput value={slip.supplier_country} onChange={(event) => updateSlip("supplier_country", event.target.value)} />
                  </Field>
                  <Field label="Transportation name">
                    <TextInput value={slip.ocean_company} onChange={(event) => updateSlip("ocean_company", event.target.value)} />
                  </Field>
                  <Field label="Expected date">
                    <TextInput type="date" value={slip.expected_delivery_date} onChange={(event) => updateSlip("expected_delivery_date", event.target.value)} />
                  </Field>
                  <Field label="Tracking / bill no.">
                    <TextInput value={slip.tracking_number} onChange={(event) => updateSlip("tracking_number", event.target.value)} />
                  </Field>
                  <div className="sm:col-span-2 xl:col-span-4">
                    <Field label="Slip notes">
                      <textarea className="w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-100" rows={3} value={slip.notes} onChange={(event) => updateSlip("notes", event.target.value)} />
                    </Field>
                  </div>
                </div>
              </details>
            </section>

            <section className={inputPanel} aria-labelledby="import-materials-heading">
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
                <h2 id="import-materials-heading" className="text-base font-semibold text-slate-900">Materials <span className="ml-1 text-sm font-medium text-slate-500">({slipItems.length})</span></h2>
                <Button variant="secondary" size="sm" icon="plus" onClick={addSlipItem}>Add row</Button>
              </div>
              {packingList && firstPackingIssue && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-100 bg-amber-50 px-4 py-2 text-sm text-amber-950 sm:px-5">
                  <p>{itemsToReview.length} {itemsToReview.length === 1 ? "row needs" : "rows need"} review</p>
                  <Button variant="secondary" size="sm" onClick={() => revealItem(firstPackingIssue)}>Review first row</Button>
                </div>
              )}
              <div className="overflow-x-auto border-t border-slate-200">
                <table className="w-full text-sm">
                  <thead className={tableHeader}>
                    <tr>
                      <th scope="col" className="hidden px-4 py-3 sm:table-cell">S.N.</th>
                      <th scope="col" className="px-3 py-3 sm:px-4">Material</th>
                      <th scope="col" className="hidden px-4 py-3 text-right md:table-cell">Cartons</th>
                      <th scope="col" className="px-2 py-3 text-right sm:px-4">Quantity</th>
                      <th scope="col" className="hidden px-4 py-3 text-right lg:table-cell">Rate</th>
                      <th scope="col" className="hidden px-4 py-3 text-right lg:table-cell">Weight</th>
                      <th scope="col" className="px-2 py-3 text-right sm:px-4"><span className="sr-only">Edit</span></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {slipItems.map((item, index) => {
                      const open = expandedItemId === item.client_id;
                      const issues = importRowIssues(item, Boolean(packingList));
                      const needsReview = Boolean(packingList) && issues.length > 0;
                      const rowId = `packing-row-${item.client_id}`;
                      const title = item.material_name || `New material ${index + 1}`;
                      return (
                        <Fragment key={item.client_id}>
                          <tr id={rowId} className={`scroll-mt-4 ${needsReview ? "bg-amber-50/70" : open ? "bg-indigo-50/50" : "hover:bg-slate-50"}`}>
                            <td className="hidden px-4 py-3 tabular-nums text-slate-500 sm:table-cell">{index + 1}</td>
                            <th scope="row" className="min-w-[8.5rem] px-3 py-3 text-left font-medium sm:px-4">
                              <span className="block break-words text-slate-900">{title}</span>
                              <span className="mt-0.5 block text-xs font-normal text-slate-600">
                                {[item.article_code, item.source_row && `Excel row ${item.source_row}`].filter(Boolean).join(" · ")}
                              </span>
                              {needsReview && <span className="mt-0.5 block text-xs font-medium text-amber-800">Needs review</span>}
                            </th>
                            <td className="hidden whitespace-nowrap px-4 py-3 text-right tabular-nums md:table-cell">{item.carton_qty === "" ? "—" : formatNumber(item.carton_qty)}</td>
                            <td className="px-2 py-3 text-right tabular-nums sm:px-4">
                              <span className="whitespace-nowrap font-medium text-slate-900">{item.ordered_qty === "" ? "—" : formatNumber(item.ordered_qty)}</span>
                              {item.unit && <span className="block text-xs text-slate-600 sm:ml-1 sm:inline">{item.unit}</span>}
                            </td>
                            <td className="hidden whitespace-nowrap px-4 py-3 text-right tabular-nums lg:table-cell">{item.unit_price === "" ? "—" : formatMoney(item.unit_price, item.price_currency)}</td>
                            <td className="hidden whitespace-nowrap px-4 py-3 text-right tabular-nums lg:table-cell">{formatWeight(item.total_weight_kg)}</td>
                            <td className="px-2 py-3 text-right sm:px-4">
                              <Button
                                variant="secondary"
                                size="sm"
                                aria-label={`${open ? "Close" : "Edit"} material row ${index + 1}`}
                                aria-expanded={open}
                                onClick={() => setExpandedItemId(open ? null : item.client_id)}
                              >
                                <span className="hidden sm:inline">{open ? "Done" : "Edit"}</span>
                                <ChevronDown size={14} aria-hidden="true" className={open ? "rotate-180" : ""} />
                              </Button>
                            </td>
                          </tr>
                          {open && (
                            <tr>
                              <td colSpan={7} className="bg-slate-50 px-3 py-4 sm:px-5">
                                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                                  <div>
                                    <p className="font-semibold text-slate-900">Edit material row {index + 1}</p>
                                    {needsReview && <p className="mt-1 text-xs font-medium text-amber-800">Enter {issues.join(", ")}.</p>}
                                  </div>
                                  <div className="flex flex-wrap gap-2">
                                    {packingList && canKeepAsPackingNote(item) && slipItems.length > 1 && (
                                      <Button size="sm" variant="secondary" onClick={() => keepAsPackingNote(item)}>Keep as packing note</Button>
                                    )}
                                    <Button size="sm" variant="ghost" icon="delete" onClick={() => removeSlipItem(index)} disabled={slipItems.length === 1}>Remove row</Button>
                                  </div>
                                </div>
                                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                                    <Field label="Existing raw material">
                                      <Select
                                        options={materialOptions}
                                        value={getSelectedMaterialOption(item.raw_material_id)}
                                        onChange={(selected) => updateSlipItem(index, "raw_material_id", selected?.value || "")}
                                        placeholder="Search raw material..."
                                        isClearable
                                        menuPortalTarget={document.body}
                                        menuPosition="fixed"
                                        styles={selectStyles}
                                      />
                                    </Field>
                                    <Field label="Name">
                                      <TextInput value={item.material_name} onChange={(event) => updateSlipItem(index, "material_name", event.target.value)} required />
                                    </Field>
                                    <Field label="Article code">
                                      <TextInput value={item.article_code} onChange={(event) => updateSlipItem(index, "article_code", event.target.value)} />
                                    </Field>
                                    <Field label="Category">
                                      <SelectInput value={getCategorySelectValue(item)} onChange={(event) => updateItemCategory(index, event.target.value)}>
                                        <option value="">Select category</option>
                                        {categoryOptions.map((category) => (
                                          <option key={category} value={category}>
                                            {category}
                                          </option>
                                        ))}
                                        <option value={OTHER_CATEGORY_VALUE}>Other</option>
                                      </SelectInput>
                                      {customCategoryItems[item.client_id] ? (
                                        <TextInput
                                          className="mt-2"
                                          value={item.category}
                                          onChange={(event) => updateSlipItem(index, "category", event.target.value)}
                                          placeholder="Enter new category"
                                        />
                                      ) : null}
                                    </Field>
                                    <Field label="Color">
                                      <TextInput value={item.color} onChange={(event) => updateSlipItem(index, "color", event.target.value)} />
                                    </Field>
                                    <Field label="Size">
                                      <TextInput
                                        value={item.size}
                                        onChange={(event) => updateSlipItem(index, "size", event.target.value)}
                                        placeholder="26-30, 31-35..."
                                      />
                                    </Field>
                                    <Field label="CTN">
                                      <TextInput
                                        type="text"
                                        inputMode="decimal"
                                        value={item.carton_qty}
                                        onChange={(event) => updateSlipItem(index, "carton_qty", decimalNumberValue(event.target.value))}
                                      />
                                    </Field>
                                    <Field label="QTY/CTN">
                                      <TextInput
                                        type="text"
                                        inputMode="decimal"
                                        value={item.qty_per_carton}
                                        onChange={(event) => updateSlipItem(index, "qty_per_carton", decimalNumberValue(event.target.value))}
                                      />
                                    </Field>
                                    <Field label="Total qty">
                                      <TextInput
                                        type="text"
                                        inputMode="decimal"
                                        value={item.ordered_qty}
                                        onChange={(event) => updateSlipItem(index, "ordered_qty", decimalNumberValue(event.target.value))}
                                        required
                                      />
                                    </Field>
                                    <Field label="Unit">
                                      <TextInput value={item.unit} onChange={(event) => updateSlipItem(index, "unit", event.target.value)} />
                                    </Field>
                                    <Field label="Weight per carton (kg)">
                                      <TextInput type="number" min="0" max="999999999.999" step="0.001" value={item.weight_per_carton_kg} onChange={(event) => updateSlipItem(index, "weight_per_carton_kg", event.target.value)} />
                                    </Field>
                                    <Field label="Total weight (kg)">
                                      <TextInput type="number" min="0" max="999999999.999" step="0.001" value={item.total_weight_kg} onChange={(event) => updateSlipItem(index, "total_weight_kg", event.target.value)} />
                                    </Field>
                                    <Field label="Rate">
                                      <TextInput
                                        type="text"
                                        inputMode="decimal"
                                        value={item.unit_price}
                                        onChange={(event) => updateSlipItem(index, "unit_price", decimalNumberValue(event.target.value))}
                                      />
                                    </Field>
                                    <Field label="Amount">
                                      <TextInput value={formatMoney(Number(item.ordered_qty || 0) * Number(item.unit_price || 0), item.price_currency)} disabled />
                                    </Field>
                                    <Field label="Currency">
                                      <SelectInput value={item.price_currency || "RMB"} onChange={(event) => updateSlipItem(index, "price_currency", event.target.value)}>
                                        {priceCurrencyOptions.map((currency) => (
                                          <option key={currency} value={currency}>
                                            {currency}
                                          </option>
                                        ))}
                                      </SelectInput>
                                    </Field>
                                    <Field label="Creditor">
                                      <TextInput value={item.creditor} onChange={(event) => updateSlipItem(index, "creditor", event.target.value)} />
                                    </Field>
                                    <Field label="Note">
                                      <TextInput value={item.notes} onChange={(event) => updateSlipItem(index, "notes", event.target.value)} placeholder="SAMBA, BOSS LS..." />
                                    </Field>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {packingNotes.length > 0 && (
                <div className="border-t border-slate-200 bg-slate-50 px-4 py-3 text-sm sm:px-5">
                  <h3 className="font-semibold text-slate-900">Packing-only lines</h3>
                  <ul className="mt-1 divide-y divide-slate-200 text-slate-700">
                    {packingNotes.map((item) => (
                      <li key={item.client_id} className="flex flex-wrap items-center justify-between gap-x-3 py-1">
                        <span>{describePackingNote(item)}</span>
                        <Button variant="ghost" size="sm" onClick={() => restorePackingNote(item)}>Restore as material</Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white/95 p-3 pr-16 shadow-sm backdrop-blur">
              {saveError && <p role="alert" className="w-full break-words rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{saveError}</p>}
              <p className="text-sm text-slate-600">{slipItems.length} material {slipItems.length === 1 ? "row" : "rows"}{packingNotes.length > 0 && ` · ${packingNotes.length} packing-only`}</p>
              <div className="ml-auto flex flex-wrap gap-2">
                <Button variant="secondary" onClick={resetSlip} disabled={readingPackingList || savingSlip}>Discard draft</Button>
                <Button type="submit" icon="check" disabled={readingPackingList || savingSlip}>
                  {savingSlip ? "Saving…" : editingId ? "Update slip" : "Create slip"}
                </Button>
              </div>
            </div>
          </form>
        </section>
      )}

      {!showSlipForm && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-4 rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
            <div aria-label="Import tracking views" role="group" className="flex flex-wrap gap-1 rounded-lg bg-slate-100 p-1">
              {workspaceViews.map(({ key, label: viewLabel, icon: ViewIcon }) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={workspaceView === key}
                  onClick={() => setWorkspaceView(key)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${workspaceView === key ? "bg-white text-indigo-700 shadow-sm" : "text-slate-600 hover:text-slate-900"}`}
                >
                  <ViewIcon size={15} aria-hidden="true" /> {viewLabel}
                </button>
              ))}
            </div>
            <Button variant="ghost" size="sm" icon="refresh" onClick={load} disabled={loading}>Refresh</Button>
            <div className="grid w-full min-w-0 grid-cols-2 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(9rem,11rem)_minmax(9rem,11rem)]">
              <div className="relative col-span-2 md:col-span-1">
                <label htmlFor="import-search" className="mb-1.5 block text-sm font-medium text-slate-700">Search slips</label>
                <div className="relative">
                  <Search size={16} aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500" />
                  <input
                    id="import-search"
                    placeholder="Slip number, shipper, material or container"
                    value={filters.search}
                    onChange={(event) => changeFilter("search", event.target.value)}
                    className="w-full rounded-xl border border-slate-200 bg-white py-2.5 pl-10 pr-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-100"
                  />
                </div>
              </div>
              <Field label="Order date from">
                <TextInput type="date" value={filters.date_from} onChange={(event) => changeFilter("date_from", event.target.value)} />
              </Field>
              <Field label="Order date to">
                <TextInput type="date" value={filters.date_to} onChange={(event) => changeFilter("date_to", event.target.value)} />
              </Field>
            </div>
          </div>

          {loading ? (
            <p className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-600" role="status">Loading import slips…</p>
          ) : workspaceView === "list" ? (
            <section className={`${inputPanel} overflow-hidden`} aria-label="Import slips">
              {orders.length === 0 ? (
                <div className="px-4 py-12 text-center">
                  <p className="font-semibold text-slate-900">No slips found</p>
                  <p className="mt-1 text-sm text-slate-600">{filters.search || filters.date_from || filters.date_to ? "Try a different search or date range." : "Import an Excel packing list or start a new slip."}</p>
                </div>
              ) : (
                <>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className={tableHeader}>
                        <tr>
                          <th scope="col" className="px-3 py-3 sm:px-4">Slip / shipper</th>
                          <th scope="col" className="px-2 py-3 sm:px-4">Stage</th>
                          <th scope="col" className="hidden px-4 py-3 md:table-cell">Destination</th>
                          <th scope="col" className="hidden px-4 py-3 text-right lg:table-cell">Materials</th>
                          <th scope="col" className="hidden px-4 py-3 lg:table-cell">Order date</th>
                          <th scope="col" className="px-2 py-3 text-right sm:px-4"><span className="sr-only">Actions</span></th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {visibleSlips.map((order) => {
                          const receipt = getStockEntryStatus(order);
                          return (
                            <tr key={order.id} className="hover:bg-slate-50">
                              <th scope="row" className="px-3 py-3 text-left font-medium sm:px-4">
                                <button type="button" onClick={() => openViewingOrder(order)} className="break-words rounded text-left font-semibold text-indigo-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">{order.order_number}</button>
                                <p className="mt-0.5 break-words text-xs font-normal text-slate-600">{order.sender_name || order.supplier_name || "—"}</p>
                              </th>
                              <td className="px-2 py-3 sm:px-4">
                                <StatusBadge tone={statusTone[order.status] || "neutral"}>{boardColumns.find((stage) => stage.key === order.status)?.title || label(order.status)}</StatusBadge>
                                <p className="mt-1 text-xs text-slate-600">{receipt.label}</p>
                              </td>
                              <td className="hidden px-4 py-3 text-slate-700 md:table-cell">
                                {order.destination || "—"}
                                {firstContainer(order).container_number && <p className="mt-0.5 text-xs text-slate-600">{firstContainer(order).container_number}</p>}
                              </td>
                              <td className="hidden px-4 py-3 text-right tabular-nums text-slate-700 lg:table-cell">{order.items?.length || 0}</td>
                              <td className="hidden whitespace-nowrap px-4 py-3 text-slate-700 lg:table-cell">{compactDate(order.order_date) || "—"}</td>
                              <td className="px-2 py-3 sm:px-4">
                                <div className="flex justify-end gap-1">
                                  {canEditImport && <Button variant="ghost" size="sm" icon="edit" iconOnly onClick={() => editSlip(order)}>Edit {order.order_number}</Button>}
                                  {canDeleteImport && <Button variant="ghost" size="sm" icon="delete" iconOnly onClick={() => deleteSlip(order)}>Delete {order.order_number}</Button>}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 p-3 sm:px-4">
                    <p className="text-sm text-slate-600">
                      {(currentSlipsPage - 1) * SLIPS_PER_PAGE + 1}–{(currentSlipsPage - 1) * SLIPS_PER_PAGE + visibleSlips.length} of {formatNumber(orders.length)} slips
                      {totalSlips > orders.length && ` loaded · ${formatNumber(totalSlips)} match your filters`}
                    </p>
                    {slipsPageCount > 1 && (
                      <div className="flex gap-2">
                        <Button variant="secondary" size="sm" onClick={() => setSlipsPage(currentSlipsPage - 1)} disabled={currentSlipsPage === 1}>Previous</Button>
                        <Button variant="secondary" size="sm" onClick={() => setSlipsPage(currentSlipsPage + 1)} disabled={currentSlipsPage === slipsPageCount}>Next</Button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          ) : workspaceView === "board" ? (
            <div className="overflow-x-auto pb-2">
              <div className="flex w-max min-w-full gap-3">
                {boardColumns.map((column) => {
                  const columnOrders = groupedOrders.get(column.key) || [];

                  return (
                    <section
                      key={column.key}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={(event) => {
                        event.preventDefault();
                        if (!canEditImport) return;
                        moveOrder(event.dataTransfer.getData("text/plain"), column.key);
                      }}
                      className="flex h-[70vh] min-h-[420px] max-h-[720px] w-[280px] shrink-0 flex-col overflow-hidden rounded-2xl border border-slate-200 bg-slate-50"
                    >
                      <div className="sticky top-0 z-10 shrink-0 border-b border-slate-200 bg-slate-50/95 px-3 py-3 backdrop-blur">
                        <div className="flex items-center justify-between gap-2">
                          <div>
                            <p className="text-sm font-semibold text-slate-900">{column.title}</p>
                            <p className="text-xs text-slate-500">{column.hint}</p>
                          </div>
                          <span className="rounded-full bg-white px-2.5 py-1 text-xs font-semibold text-slate-600 ring-1 ring-slate-200">
                            {columnOrders.length}
                          </span>
                        </div>
                      </div>
                      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-auto p-3">
                        {columnOrders.length ? (
                          columnOrders.map(renderCard)
                        ) : (
                          <div className="rounded-xl border border-dashed border-slate-200 bg-white/70 px-3 py-6 text-center text-xs text-slate-400">
                            Drop slips here
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            </div>
          ) : (
            <SectionCard
              title="Received materials"
              subtitle="Items that have been marked received from import slips."
              icon="check"
            >
              <div className="p-4">
                {receivedRows.length ? (
                  <>
                    <div className="space-y-3 md:hidden">
                      {paginatedReceivedRows.map((row) => (
                        <article key={row.id} className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-semibold text-slate-900">{row.material_name}</p>
                              <p className="mt-1 text-xs text-slate-500">
                                {row.order_number} · {row.supplier_name || "-"}
                              </p>
                            </div>
                            <StatusBadge tone={row.remaining_qty > 0 ? "warning" : "success"}>{row.status}</StatusBadge>
                          </div>
                          <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-slate-600">
                            <p>Article: <span className="font-medium text-slate-800">{row.article_code || "-"}</span></p>
                            <p>Color: <span className="font-medium text-slate-800">{row.color || "-"}</span></p>
                            <p>Size: <span className="font-medium text-slate-800">{row.size || "-"}</span></p>
                            <p>Ordered: <span className="font-medium text-slate-800">{formatNumber(row.ordered_qty)} {row.unit}</span></p>
                            <p>CTN: <span className="font-medium text-slate-800">{formatNumber(row.carton_qty)}</span></p>
                            <p>Price: <span className="font-medium text-slate-800">{formatMoney(row.unit_price, row.price_currency)}</span></p>
                            <p>Received: <span className="font-medium text-slate-800">{formatNumber(row.received_qty)} {row.unit}</span></p>
                            <p>Total: <span className="font-medium text-slate-800">{formatMoney(row.total_price, row.price_currency)}</span></p>
                            <p>Damaged: <span className="font-medium text-slate-800">{formatNumber(row.damaged_qty)} {row.unit}</span></p>
                            <p>Short: <span className="font-medium text-slate-800">{formatNumber(row.short_qty)} {row.unit}</span></p>
                          </div>
                        </article>
                      ))}
                    </div>

                    <div className="hidden overflow-x-auto md:block">
                      <table className="min-w-full divide-y divide-slate-200 text-sm">
                        <thead className="bg-slate-50">
                          <tr>
                            {["Order", "Material", "Article", "Category", "Color", "Size", "CTN", "QTY/CTN", "Qty", "Unit", "Rate", "Amount", "Creditor", "Received", "Damaged", "Short", "Remaining", "Supplier", "Container", "Note", "Status"].map((heading) => (
                              <th key={heading} className="whitespace-nowrap px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                                {heading}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 bg-white">
                          {paginatedReceivedRows.map((row) => (
                            <tr key={row.id} className="hover:bg-slate-50">
                              <td className="whitespace-nowrap px-3 py-3 font-medium text-slate-900">{row.order_number}</td>
                              <td className="min-w-[180px] px-3 py-3 text-slate-700">{row.material_name}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.article_code || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.category || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.color || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.size || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.carton_qty)}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.qty_per_carton)}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.ordered_qty)}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.unit}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatMoney(row.unit_price, row.price_currency)}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatMoney(row.total_price, row.price_currency)}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.creditor || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 font-semibold text-emerald-700">{formatNumber(row.received_qty)} {row.unit}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.damaged_qty)} {row.unit}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.short_qty)} {row.unit}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(row.remaining_qty)} {row.unit}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.supplier_name || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3 text-slate-600">{row.container_number}</td>
                              <td className="min-w-[140px] px-3 py-3 text-slate-600">{row.notes || "-"}</td>
                              <td className="whitespace-nowrap px-3 py-3">
                                <StatusBadge tone={row.remaining_qty > 0 ? "warning" : "success"}>{row.status}</StatusBadge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {receivedPageCount > 1 ? (
                      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                        <p className="text-sm text-slate-500">
                          Showing {formatNumber(paginatedReceivedRows.length)} of {formatNumber(receivedRows.length)} received rows · Page {formatNumber(receivedPage)} of {formatNumber(receivedPageCount)}
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setReceivedRowsPage((page) => Math.max(1, page - 1))}
                            disabled={receivedPage <= 1}
                          >
                            Previous
                          </Button>
                          {receivedPageNumbers.map((page, index) => {
                            const previousPage = receivedPageNumbers[index - 1];
                            const showGap = previousPage && page - previousPage > 1;

                            return (
                              <div key={page} className="flex items-center gap-2">
                                {showGap ? <span className="text-sm text-slate-400">...</span> : null}
                                <button
                                  type="button"
                                  onClick={() => setReceivedRowsPage(page)}
                                  className={`h-9 min-w-9 rounded-xl px-3 text-sm font-semibold transition ${
                                    page === receivedPage
                                      ? "bg-indigo-600 text-white"
                                      : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                                  }`}
                                >
                                  {page}
                                </button>
                              </div>
                            );
                          })}
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setReceivedRowsPage((page) => Math.min(receivedPageCount, page + 1))}
                            disabled={receivedPage >= receivedPageCount}
                          >
                            Next
                          </Button>
                        </div>
                      </div>
                    ) : receivedRows.length ? (
                      <p className="mt-4 border-t border-slate-100 pt-4 text-sm text-slate-500">
                        Showing {formatNumber(receivedRows.length)} received row{receivedRows.length === 1 ? "" : "s"}.
                      </p>
                    ) : null}
                  </>
                ) : (
                  <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">
                    No received materials yet. Use Record received on a slip first.
                  </div>
                )}
              </div>
            </SectionCard>
          )}
        </div>
      )}

      {viewingOrder ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-5xl overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-200">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 p-5">
              <div>
                <p className="text-base font-semibold text-slate-900">Items in {viewingOrder.order_number}</p>
                <p className="mt-1 text-sm text-slate-500">
                  Showing {formatNumber(paginatedViewingItems.length)} of {formatNumber(viewingItems.length)} items.
                </p>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="secondary" icon="download" onClick={() => exportOrderSlip(viewingOrder)}>
                  Export Excel
                </Button>
                <Button variant="secondary" onClick={() => setViewingOrder(null)}>
                  Close
                </Button>
              </div>
            </div>

            <div className="max-h-[72vh] overflow-auto p-4">
              {viewingOrder.notes && (
                <details className="mb-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
                  <summary className="cursor-pointer font-medium">Slip notes</summary>
                  <p className="mt-2 whitespace-pre-wrap break-words">{viewingOrder.notes}</p>
                </details>
              )}
              <div className="space-y-3 md:hidden">
                {paginatedViewingItems.map((item) => {
                  const itemStatus = getItemStockStatus(item);
                  const isTest = Number(viewingOrder.is_test ?? 1) === 1;
                  const canReceiveItem = itemStatus.remaining > 0;
                  const isReceivingItem = receivingItemIds.includes(item.id);

                  return (
                    <article key={item.id} className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-slate-900">{item.material_name}</p>
                          <p className="mt-1 text-xs text-slate-500">{item.category || "-"} · {item.color || "-"} · {item.size || "-"}</p>
                        </div>
                        <StatusBadge tone={itemStatus.tone}>{itemStatus.label}</StatusBadge>
                      </div>
                      <div className="mt-3 grid grid-cols-2 gap-2 text-xs text-slate-600">
                        <p>Ordered: <span className="font-medium text-slate-800">{formatNumber(item.ordered_qty)} {item.unit || ""}</span></p>
                        {item.weight_per_carton_kg != null && <p>Weight / CTN: <strong>{formatWeight(item.weight_per_carton_kg)}</strong></p>}
                        {item.total_weight_kg != null && <p>Total weight: <strong>{formatWeight(item.total_weight_kg)}</strong></p>}
                        <p>Size: <span className="font-medium text-slate-800">{item.size || "-"}</span></p>
                        <p>CTN: <span className="font-medium text-slate-800">{formatNumber(item.carton_qty || 0)}</span></p>
                        <p>QTY/CTN: <span className="font-medium text-slate-800">{formatNumber(item.qty_per_carton || 0)}</span></p>
                        <p>Price: <span className="font-medium text-slate-800">{formatMoney(item.unit_price || 0, item.price_currency)}</span></p>
                        <p>Received: <span className="font-medium text-slate-800">{formatNumber(item.received_qty || 0)} {item.unit || ""}</span></p>
                        <p>Total: <span className="font-medium text-slate-800">{formatMoney(Number(item.ordered_qty || 0) * Number(item.unit_price || 0), item.price_currency)}</span></p>
                        <p>Damaged: <span className="font-medium text-slate-800">{formatNumber(item.damaged_qty || 0)} {item.unit || ""}</span></p>
                        <p>Short: <span className="font-medium text-slate-800">{formatNumber(item.short_qty || 0)} {item.unit || ""}</span></p>
                      </div>
                      <div className="mt-3 grid gap-2">
                        {item.raw_material_id ? (
                          <Button size="sm" variant="secondary" icon="check" disabled>
                            Linked material
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            icon="plus"
                            disabled={!canEditImport}
                            onClick={() => createMaterialFromSlip(viewingOrder, item)}
                          >
                            {isTest ? "Create test material" : "Create material"}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant={canReceiveItem ? "primary" : "secondary"}
                          icon="check"
                          disabled={!canReceiveItem || !canEditImport || isReceivingItem}
                          onClick={() => quickReceiveItem(viewingOrder, item)}
                        >
                          {isReceivingItem ? "Saving..." : isTest ? "Mark received" : "Record received"}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!canEditImport}
                          onClick={() => openSplitModal(viewingOrder, item)}
                        >
                          Split by article
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </div>

              <div className="hidden overflow-x-auto md:block">
                <table className="min-w-full divide-y divide-slate-200 text-sm">
                  <thead className="bg-slate-50">
                    <tr>
                      {["Material", "Article", "Category", "Color", "Size", "CTN", "QTY/CTN", "Qty", "Unit", "Rate", "Amount", "Weight / CTN", "Total weight", "Creditor", "Note", "Received", "Damaged", "Short", "Remaining", "Status", "Material Link", "Action"].map((heading) => (
                        <th key={heading} className="whitespace-nowrap px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {paginatedViewingItems.map((item) => {
                      const itemStatus = getItemStockStatus(item);
                      const isTest = Number(viewingOrder.is_test ?? 1) === 1;
                      const canReceiveItem = itemStatus.remaining > 0;
                      const isReceivingItem = receivingItemIds.includes(item.id);

                      return (
                        <tr key={item.id} className="hover:bg-slate-50">
                          <td className="min-w-[180px] px-3 py-3 font-medium text-slate-900">{item.material_name}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.article_code || "-"}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.category || "-"}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.color || "-"}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.size || "-"}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(item.carton_qty || 0)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(item.qty_per_carton || 0)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(item.ordered_qty)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.unit || ""}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatMoney(item.unit_price || 0, item.price_currency)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatMoney(Number(item.ordered_qty || 0) * Number(item.unit_price || 0), item.price_currency)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatWeight(item.weight_per_carton_kg)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatWeight(item.total_weight_kg)}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{item.creditor || "-"}</td>
                          <td className="min-w-[120px] px-3 py-3 text-slate-600">{item.notes || "-"}</td>
                          <td className="whitespace-nowrap px-3 py-3 font-semibold text-emerald-700">{formatNumber(item.received_qty || 0)} {item.unit || ""}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(item.damaged_qty || 0)} {item.unit || ""}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(item.short_qty || 0)} {item.unit || ""}</td>
                          <td className="whitespace-nowrap px-3 py-3 text-slate-600">{formatNumber(itemStatus.remaining)} {item.unit || ""}</td>
                          <td className="whitespace-nowrap px-3 py-3">
                            <StatusBadge tone={itemStatus.tone}>{itemStatus.label}</StatusBadge>
                          </td>
                          <td className="whitespace-nowrap px-3 py-3">
                            {item.raw_material_id ? (
                              <StatusBadge tone="success">Linked</StatusBadge>
                            ) : (
                              <Button
                                size="sm"
                                icon="plus"
                                disabled={!canEditImport}
                                onClick={() => createMaterialFromSlip(viewingOrder, item)}
                              >
                                {isTest ? "Create test material" : "Create material"}
                              </Button>
                            )}
                          </td>
                          <td className="whitespace-nowrap px-3 py-3">
                            <div className="flex gap-2">
                              <Button
                                size="sm"
                                variant={canReceiveItem ? "primary" : "secondary"}
                                icon="check"
                                disabled={!canReceiveItem || !canEditImport || isReceivingItem}
                                onClick={() => quickReceiveItem(viewingOrder, item)}
                              >
                                {isReceivingItem ? "Saving..." : isTest ? "Mark received" : "Record received"}
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={!canEditImport}
                                onClick={() => openSplitModal(viewingOrder, item)}
                              >
                                Split
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {viewingPageCount > 1 ? (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
                  <p className="text-sm text-slate-500">
                    Page {formatNumber(viewingPage)} of {formatNumber(viewingPageCount)}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setViewingItemsPage((page) => Math.max(1, page - 1))}
                      disabled={viewingPage <= 1}
                    >
                      Previous
                    </Button>
                    {viewingPageNumbers.map((page, index) => {
                      const previousPage = viewingPageNumbers[index - 1];
                      const showGap = previousPage && page - previousPage > 1;

                      return (
                        <div key={page} className="flex items-center gap-2">
                          {showGap ? <span className="text-sm text-slate-400">...</span> : null}
                          <button
                            type="button"
                            onClick={() => setViewingItemsPage(page)}
                            className={`h-9 min-w-9 rounded-xl px-3 text-sm font-semibold transition ${
                              page === viewingPage
                                ? "bg-indigo-600 text-white"
                                : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                            }`}
                          >
                            {page}
                          </button>
                        </div>
                      );
                    })}
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setViewingItemsPage((page) => Math.min(viewingPageCount, page + 1))}
                      disabled={viewingPage >= viewingPageCount}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {splitModal ? (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm">
          <div className="max-h-[90vh] w-full max-w-4xl overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-200">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 p-5">
              <div>
                <p className="text-base font-semibold text-slate-900">Allocate {splitModal.item.material_name}</p>
                <p className="mt-1 text-sm text-slate-500">
                  Step 1 saves the product breakdown. Step 2 posts received quantities into usable stock.
                </p>
              </div>
              <Button variant="secondary" onClick={() => setSplitModal(null)}>
                Close
              </Button>
            </div>

            <div className="max-h-[70vh] space-y-4 overflow-auto p-5">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-3">
                  <p className="text-xs font-bold uppercase tracking-wide text-indigo-600">Step 1 · Save allocation</p>
                  <p className="mt-1 text-sm text-indigo-950">
                    Creates or links each raw material and records its allocated quantity. Stock does not change.
                  </p>
                </div>
                <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                  <p className="text-xs font-bold uppercase tracking-wide text-emerald-600">Step 2 · Add received stock</p>
                  <p className="mt-1 text-sm text-emerald-950">
                    Available after receipt. Each saved quantity can be added to stock only once.
                  </p>
                </div>
              </div>

              <div className={`rounded-xl border p-3 text-sm ${
                splitTotalQty > splitMaxQty ? "border-red-200 bg-red-50 text-red-700" : "border-emerald-200 bg-emerald-50 text-emerald-700"
              }`}>
                <div className="flex flex-wrap justify-between gap-2">
                  <span>Allocated: <strong>{formatNumber(splitTotalQty)} / {formatNumber(splitMaxQty)} {splitModal.item.unit || ""}</strong></span>
                  <span>Remaining to assign: <strong>{formatNumber(splitRemainingQty)} {splitModal.item.unit || ""}</strong></span>
                  <span>Received available to post: <strong>{formatNumber(splitReceivedAvailable)} {splitModal.item.unit || ""}</strong></span>
                </div>
              </div>

              {splitAllocationLocked ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                  Allocation fields are locked because stock has already been posted from this breakdown.
                </div>
              ) : null}

              <div className="space-y-3">
                {splitRows.map((row, index) => (
                  <div key={row.client_id} className="grid gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 md:grid-cols-[1fr_1fr_0.8fr_0.8fr_0.8fr_auto]">
                    <Field label="Product article">
                      <TextInput
                        value={row.product_article}
                        onChange={(event) => updateSplitRow(index, "product_article", event.target.value)}
                        placeholder="NK-201"
                        disabled={splitAllocationLocked}
                      />
                    </Field>
                    <Field label="Product name">
                      <TextInput
                        value={row.product_name}
                        onChange={(event) => updateSplitRow(index, "product_name", event.target.value)}
                        placeholder="NK-201_Black raw material name"
                        disabled={splitAllocationLocked}
                      />
                    </Field>
                    <Field label="Color">
                      <TextInput
                        value={row.color}
                        onChange={(event) => updateSplitRow(index, "color", event.target.value)}
                        disabled={splitAllocationLocked}
                      />
                    </Field>
                    <Field label="Size">
                      <TextInput
                        value={row.size}
                        onChange={(event) => updateSplitRow(index, "size", event.target.value)}
                        disabled={splitAllocationLocked}
                      />
                    </Field>
                    <Field label={`Qty (${splitModal.item.unit || "pcs"})`}>
                      <TextInput
                        type="number"
                        min="0"
                        value={row.quantity}
                        onChange={(event) => updateSplitRow(index, "quantity", event.target.value)}
                        disabled={splitAllocationLocked}
                      />
                    </Field>
                    <div className="flex flex-col items-stretch justify-end gap-2">
                      {row.id ? (
                        <Button
                          type="button"
                          size="sm"
                          variant={row.stock_added_at ? "secondary" : "primary"}
                          disabled={
                            Boolean(row.stock_added_at) ||
                            addingSplitStockIds.includes(row.id) ||
                            splitReceivedQty <= 0 ||
                            Number(row.quantity || 0) > splitReceivedAvailable
                          }
                          onClick={() => addSplitStockToRawMaterial(row)}
                        >
                          {row.stock_added_at
                            ? "Added to stock"
                            : addingSplitStockIds.includes(row.id)
                              ? "Adding..."
                              : splitReceivedQty <= 0
                                ? "Waiting for receipt"
                                : Number(row.quantity || 0) > splitReceivedAvailable
                                  ? `Only ${formatNumber(splitReceivedAvailable)} received`
                                  : `Add ${formatNumber(row.quantity)} to stock`}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        disabled={splitRows.length <= 1 || splitAllocationLocked}
                        onClick={() => removeSplitRow(index)}
                      >
                        Remove
                      </Button>
                    </div>
                    <div className="md:col-span-6">
                      {row.id ? (
                        <div className={`mb-3 rounded-lg border px-3 py-2 text-xs ${
                          row.stock_added_at
                            ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                            : splitReceivedQty <= 0
                              ? "border-amber-200 bg-amber-50 text-amber-800"
                              : "border-slate-200 bg-white text-slate-600"
                        }`}>
                          <strong>{row.raw_material_name || row.product_name}</strong>
                          {" · "}Allocated {formatNumber(row.quantity)} {splitModal.item.unit || ""}
                          {" · "}Current stock {formatNumber(row.raw_material_stock)}
                          {" · "}
                          {row.stock_added_at
                            ? `Added to stock${row.stock_added_by_name ? ` by ${row.stock_added_by_name}` : ""}`
                            : splitReceivedQty <= 0
                              ? "Stock posting pending receipt"
                              : "Ready for stock posting"}
                        </div>
                      ) : null}
                      <Field label="Note">
                        <TextInput
                          value={row.note}
                          onChange={(event) => updateSplitRow(index, "note", event.target.value)}
                          placeholder="Optional"
                          disabled={splitAllocationLocked}
                        />
                      </Field>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 p-5">
              <Button type="button" variant="secondary" onClick={addSplitRow} disabled={splitAllocationLocked}>
                Add split row
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="secondary" onClick={() => setSplitModal(null)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={savingSplits || splitTotalQty > splitMaxQty || splitAllocationLocked}
                  onClick={saveSplitRows}
                >
                  {savingSplits ? "Saving..." : "Save allocation"}
                </Button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
