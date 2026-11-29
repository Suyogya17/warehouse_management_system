import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ShoppingCart,
  Clock,
  Plus,
  Minus,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  X,
  Package as PackageIcon,
} from "lucide-react";
import { useNavigate } from "react-router-dom";

import EmptyState from "../../components/EmptyState";
import PageHeader from "../../components/PageHeader";
import NClassificationFilter from "../../components/NClassificationFilter";
import ProductTypeBadges from "../../components/ProductTypeBadges";
import SectionCard from "../../components/SectionCard";
import MultiSeriesFilter from "../../components/MultiSeriesFilter";

import { useAuth } from "../../context/AuthContext";
import { useDataRefresh } from "../../hooks/useDataRefresh";
import { useDashboardProductRotation } from "../../hooks/useDashboardProductRotation";
import { useProductInterestTracking } from "../../hooks/useProductInterestTracking";
import { useReserveStock } from "../../hooks/useReserveStock";

import { api, APP_BASE_URL } from "../../services/api";
import { getCustomerVisibleStock, getRoundedCartons } from "../../utils/displayStock";
import { formatNumber, formatProductPriceForUser } from "../../utils/format";
import { matchesCommissionFilter, matchesProductNClassification } from "../../utils/commission";
import {
  buildProductRotationRanks,
  sortProductGroupsByRotation,
  sortProductsByDisplayOrder,
} from "../../utils/productOrdering";

const getAvailableQty = (product, user) => {
  if (["ADMIN", "CO_ADMIN"].includes(String(user?.role || "").toUpperCase())) {
    const available = Number(product?.available_qty ?? product?.quantity ?? 0);
    return Number.isFinite(available) ? Math.max(0, Math.floor(available)) : 0;
  }

  return getCustomerVisibleStock(product);
};

const getArticleKey = (item) =>
  item.article_code || item.name?.split("_")?.[0] || `product-${item.id}`;

const getSeriesName = (soleCode = "") =>
  String(soleCode)
    .replace(/[-_\s]*sole$/i, "")
    .trim();

const isActiveOffer = (item) =>
  Number(item.offer_enabled) === 1 &&
  (!item.offer_ends_at || new Date(item.offer_ends_at).getTime() >= Date.now());

const getNextSort = (current) => {
  if (current === "display") return "newest";
  if (current === "newest") return "oldest";
  return "display";
};

const getSortLabel = (sort) => {
  if (sort === "display") return "Shared rotation";
  if (sort !== "oldest") return "Newest";
  return "Oldest";
};

const CATALOG_VIEW_STORAGE_KEY = "userProductCatalogView";
const DEFAULT_FILTERS = {
  search: "",
  size: "",
  stock: "all",
  visibility: "all",
  series: [],
  commission: "all",
  nClassification: "all",
};

const getSavedCatalogView = () => {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CATALOG_VIEW_STORAGE_KEY) || "{}");
    return {
      filters: { ...DEFAULT_FILTERS, ...(saved.filters || {}), series: Array.isArray(saved.filters?.series) ? saved.filters.series : [] },
      sort: saved.sort || "display",
      page: Math.max(1, Number(saved.page) || 1),
    };
  } catch {
    return { filters: DEFAULT_FILTERS, sort: "display", page: 1 };
  }
};

function ProductCard({
  variants = [],
  onAddToCart,
  onUpdateCartQuantity,
  onProductInterest,
  cartByProductId,
  reserving,
  user,
}) {
  const [selectedVariant, setSelectedVariant] = useState(
    variants?.find((v) => getAvailableQty(v, user) > 0) || variants?.[0] || null
  );
  const [lightbox, setLightbox] = useState(false);
  const [touchStartX, setTouchStartX] = useState(null);

  // ✅ Fix 1 — prevent body scroll when lightbox is open (mobile Chrome)
  useEffect(() => {
    if (lightbox) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [lightbox]);

  useEffect(() => {
    if (!variants?.length) {
      setSelectedVariant(null);
      return;
    }
    setSelectedVariant((current) => {
      const refreshedCurrent = variants.find(
        (variant) => Number(variant.id) === Number(current?.id)
      );
      if (refreshedCurrent && getAvailableQty(refreshedCurrent, user) > 0) {
        return refreshedCurrent;
      }
      return variants.find((variant) => getAvailableQty(variant, user) > 0) || variants[0];
    });
  }, [user, variants]);

  const galleryVariants = useMemo(
    () =>
      variants.filter(
        (variant) => variant.image_url && getAvailableQty(variant, user) > 0
      ),
    [user, variants]
  );

  const selectedGalleryIndex = useMemo(
    () =>
      Math.max(
        0,
        galleryVariants.findIndex(
          (variant) => Number(variant.id) === Number(selectedVariant?.id)
        )
      ),
    [galleryVariants, selectedVariant]
  );

  useEffect(() => {
    if (!lightbox || galleryVariants.length <= 1) return;

    const handleKeyDown = (event) => {
      if (event.key === "ArrowLeft") {
        const prevIndex =
          (selectedGalleryIndex - 1 + galleryVariants.length) % galleryVariants.length;
        setSelectedVariant(galleryVariants[prevIndex]);
      }

      if (event.key === "ArrowRight") {
        const nextIndex = (selectedGalleryIndex + 1) % galleryVariants.length;
        setSelectedVariant(galleryVariants[nextIndex]);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [galleryVariants, lightbox, selectedGalleryIndex]);

  if (!selectedVariant) return null;

  const cartItem = cartByProductId.get(Number(selectedVariant.id));
  const isInCart = Boolean(cartItem);
  const availableQty = getAvailableQty(selectedVariant, user);
  const isLowStock = availableQty > 0 && availableQty < 10;
  const isOutOfStock = availableQty <= 0;
  const isHiddenProduct = Number(selectedVariant.is_visible) !== 1;
  const isNew =
    selectedVariant.created_at &&
    new Date(selectedVariant.created_at) > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const cartons = getRoundedCartons(availableQty, selectedVariant.inner_boxes_per_outer_box);
  const pairsPerCarton = Number(selectedVariant.inner_boxes_per_outer_box || 0);
  const cartUsesCartons = cartItem?.orderBy === "cartons" && pairsPerCarton > 0;
  const cartQuantity = Number(cartItem?.qty_ordered || 0);
  const maxCartQuantity = cartUsesCartons
    ? Math.floor(availableQty / pairsPerCarton)
    : availableQty;
  const selectedImageUrl = selectedVariant.image_url
    ? `${APP_BASE_URL}${selectedVariant.image_url}`
    : "";
  const hasMultipleImages = galleryVariants.length > 1;
  const goToGalleryImage = (direction) => {
    if (!galleryVariants.length) return;
    const nextIndex =
      (selectedGalleryIndex + direction + galleryVariants.length) % galleryVariants.length;
    setSelectedVariant(galleryVariants[nextIndex]);
  };
  const handleDownloadImage = async (event) => {
    event.stopPropagation();
    if (!selectedImageUrl) return;

    const imageName = selectedVariant.article_code || selectedVariant.name || "product-image";
    const safeImageName = imageName.replace(/[^\w-]+/g, "-");

    try {
      const response = await fetch(selectedImageUrl);
      const blob = await response.blob();
      const extension =
        blob.type === "image/avif"
          ? "avif"
          : blob.type === "image/webp"
            ? "webp"
          : blob.type === "image/png"
            ? "png"
            : "jpg";
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = `${safeImageName}.${extension}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(objectUrl);
    } catch {
      window.open(selectedImageUrl, "_blank", "noopener,noreferrer");
    }
  };
  const handleLightboxTouchEnd = (event) => {
    if (touchStartX === null || !hasMultipleImages) return;

    const deltaX = touchStartX - event.changedTouches[0].clientX;
    if (Math.abs(deltaX) > 50) {
      goToGalleryImage(deltaX > 0 ? 1 : -1);
    }
    setTouchStartX(null);
  };

  return (
    <div className="group flex flex-col rounded-2xl border border-slate-200 bg-white overflow-hidden hover:shadow-xl transition-all duration-300">
      {/* IMAGE */}
      <div className="relative aspect-[5/3] bg-slate-100 overflow-hidden">
        {selectedVariant.image_url ? (
          <img
            loading="lazy"
            decoding="async"
            width={400}
            height={300}
            src={`${APP_BASE_URL}${selectedVariant.image_url}`}
            alt={selectedVariant.name}
            onClick={() => {
              setLightbox(true);
              onProductInterest?.(selectedVariant);
            }}
            className="w-full h-full object-cover group-hover:scale-105 transition duration-500 cursor-zoom-in"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <PackageIcon className="text-slate-400" size={34} />
          </div>
        )}

        {/* BADGES */}
        <div className="absolute top-2 left-2 right-2 flex items-start justify-between">
          <div className="flex flex-wrap gap-1.5">
            {isHiddenProduct ? (
              <span className="rounded-full bg-amber-500 px-2 py-1 text-[10px] font-semibold text-white sm:text-xs">
                HIDDEN
              </span>
            ) : null}
            {isNew ? (
              <span className="bg-indigo-500 text-white text-[10px] sm:text-xs px-2 py-1 rounded-full font-semibold">
                NEW
              </span>
            ) : null}
          </div>
          {isInCart && (
            <span className="bg-green-500 text-white text-[10px] sm:text-xs px-2 py-1 rounded-full font-semibold flex items-center gap-1">
              <Check size={12} />
              In Cart
            </span>
          )}
        </div>

        {/* OUT OF STOCK OVERLAY */}
        {isOutOfStock && (
          <div className="absolute inset-0 bg-black/60 flex items-center justify-center">
            <span className="bg-red-500 text-white px-3 py-1.5 rounded-lg font-semibold text-xs">
              Out of Stock
            </span>
          </div>
        )}
      </div>

      {/* CONTENT */}
      <div className="flex flex-col">
        {/* TITLE + STOCK BADGE */}
        <div className="flex items-start justify-between gap-2">
          <h3 className="flex-1 text-sm font-bold text-slate-900 line-clamp-2 leading-snug min-h-[10px]">
            {selectedVariant.article_code || selectedVariant.name}
          </h3>
          <span
            className={`text-[10px] px-2 py-1 rounded-full font-semibold gap-2
               ${
              isOutOfStock
                ? "bg-gray-100 text-gray-600"
                : isLowStock
                ? "bg-red-100 text-red-600"
                : "bg-green-100 text-green-600"
            }`}
          >
            {isOutOfStock ? "Out" : isLowStock ? "Low" : "In Stock"}
          </span>
        </div>

        {/* SIZE */}
        {selectedVariant.size && (
          <div className="text-xs text-slate-600">
            Size: <span className="font-semibold">{selectedVariant.size}</span>
          </div>
        )}

        <ProductTypeBadges product={selectedVariant} />

        {/* COLOR VARIANTS */}
        {variants.length > 0 && (
          <div className="flex flex-row py-1">
            <div className="flex scrollbar-hidden  overflow-x-auto px-1 ">
              {variants.filter((variant) => getAvailableQty(variant, user) > 0).map((variant) => (
                  <button
                    key={variant.id}
                    onClick={() => setSelectedVariant(variant)}
                    className={`px-2 rounded-lg text-xs font-medium transition-all
                      ${
                      selectedVariant.id === variant.id
                        ? "bg-indigo-500 text-white"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                    }`}
                  >
                    {variant.color}
                  </button>
                ))}
            </div>
          </div>
        )}

        {/* STOCK INFO */}
        <div className="bg-slate-50 rounded-xl p-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500">Price</span>
            <span className="text-sm font-bold text-emerald-700">
              {formatProductPriceForUser(selectedVariant, user)}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-500">Available Stock</span>
            <span className="text-sm font-bold text-slate-900">
              {formatNumber(availableQty)} {selectedVariant.unit || "pcs"}
            </span>
          </div>
          {Number(selectedVariant.inner_boxes_per_outer_box) > 0 && (
            <div className="flex items-center justify-between border-t border-slate-200 pt-1.5">
              <span className="text-xs text-slate-500">Cartons</span>
              <span className="text-sm font-bold text-indigo-600">
                {formatNumber(cartons)}
              </span>
            </div>
          )}
        </div>

        {/* ADD TO CART BUTTON */}
        <div className="mt-auto pt-2">
          {isInCart ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-2">
              <p className="mb-2 text-center text-xs font-semibold text-emerald-800">
                Added to cart — {cartUsesCartons ? "cartons" : "pairs"}
              </p>
              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  disabled={reserving}
                  onClick={() => onUpdateCartQuantity(selectedVariant, cartQuantity - 1)}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-300 bg-white text-emerald-800 transition hover:bg-emerald-100 disabled:opacity-40"
                  aria-label="Decrease cart quantity"
                >
                  <Minus size={16} />
                </button>
                <div className="min-w-14 text-center">
                  <strong className="block text-lg text-emerald-900">{cartQuantity}</strong>
                  <span className="text-[10px] font-semibold uppercase text-emerald-700">
                    {cartUsesCartons ? "CTN" : "pairs"}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={reserving || cartQuantity >= maxCartQuantity}
                  onClick={() => onUpdateCartQuantity(selectedVariant, cartQuantity + 1)}
                  className="flex h-9 w-9 items-center justify-center rounded-lg border border-emerald-300 bg-white text-emerald-800 transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label="Increase cart quantity"
                >
                  <Plus size={16} />
                </button>
              </div>
            </div>
          ) : (
            <div className="flex justify-center">
              <button
                onClick={() => onAddToCart(selectedVariant)}
                disabled={reserving || isOutOfStock}
                className={`my-2 px-3 py-2 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-all ${
                  reserving || isOutOfStock
                    ? "bg-gray-200 text-gray-500 cursor-not-allowed"
                    : "bg-indigo-500 text-white hover:bg-indigo-600 active:scale-95"
                }`}
              >
                <Plus size={16} />
                Add to Cart
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ✅ LIGHTBOX — outside overflow:hidden, with mobile Chrome fixes */}
      {lightbox && selectedVariant.image_url && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4"
          style={{ touchAction: "none" }}   // ✅ Fix 2 — prevent swipe-back on Android
          onClick={() => setLightbox(false)}
          onTouchStart={(event) => setTouchStartX(event.touches[0].clientX)}
          onTouchEnd={handleLightboxTouchEnd}
        >
          <div
            className="relative max-w-4xl w-full max-h-[90vh] flex items-center justify-center"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={selectedImageUrl}
              alt={selectedVariant.name}
              loading="lazy"
              decoding="async"
              className="max-w-full max-h-[85vh] object-contain rounded-2xl shadow-2xl"
            />

            {hasMultipleImages && (
              <>
                <button
                  type="button"
                  onClick={() => goToGalleryImage(-1)}
                  className="absolute left-2 sm:left-4 top-1/2 -translate-y-1/2 h-11 w-11 rounded-full bg-white/90 text-slate-900 shadow-lg flex items-center justify-center hover:bg-white transition"
                  aria-label="Previous image"
                >
                  <ChevronLeft size={24} />
                </button>
                <button
                  type="button"
                  onClick={() => goToGalleryImage(1)}
                  className="absolute right-2 sm:right-4 top-1/2 -translate-y-1/2 h-11 w-11 rounded-full bg-white/90 text-slate-900 shadow-lg flex items-center justify-center hover:bg-white transition"
                  aria-label="Next image"
                >
                  <ChevronRight size={24} />
                </button>
              </>
            )}

            {/* Product name bar */}
            <div className="absolute bottom-0 left-0 right-0 bg-black/50 rounded-b-2xl px-4 py-3">
              <p className="text-white font-semibold text-sm text-center">
                {selectedVariant.article_code || selectedVariant.name}
                {selectedVariant.color && (
                  <span className="ml-2 text-slate-300 font-normal">
                    · {selectedVariant.color}
                  </span>
                )}
              </p>
            </div>

            <div className="absolute -top-4 -right-4 flex gap-2">
              <button
                type="button"
                onClick={handleDownloadImage}
                className="bg-white text-slate-800 rounded-full w-10 h-10 flex items-center justify-center shadow-lg hover:bg-slate-100 transition-all"
                aria-label="Download image"
              >
                <Download size={18} />
              </button>
              <button
                type="button"
                onClick={() => setLightbox(false)}
                className="bg-white text-slate-800 rounded-full w-10 h-10 flex items-center justify-center shadow-lg hover:bg-slate-100 transition-all"
                aria-label="Close image viewer"
              >
                <X size={20} />
              </button>
            </div>
          </div>

          {hasMultipleImages && (
            <div
              className="absolute bottom-4 left-1/2 -translate-x-1/2 max-w-[92vw] overflow-x-auto"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex items-center gap-2 rounded-full bg-black/40 px-3 py-2">
                {galleryVariants.map((variant, index) => (
                  <button
                    type="button"
                    key={variant.id}
                    onClick={() => setSelectedVariant(variant)}
                    className={`h-12 w-12 shrink-0 overflow-hidden rounded-lg border-2 ${
                      index === selectedGalleryIndex
                        ? "border-white"
                        : "border-white/20 opacity-70"
                    }`}
                    aria-label={`View ${variant.color || variant.name}`}
                  >
                    <img
                      src={`${APP_BASE_URL}${variant.image_url}`}
                      alt={variant.name}
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

    </div>
  );
}

export default function FinishedGoodsUserPage() {
  const { token, user } = useAuth();
  const navigate = useNavigate();
  const canBook = user?.role === "USER";
  const isAdminOrderEntry = ["ADMIN", "CO_ADMIN"].includes(
    String(user?.role || "").toUpperCase()
  );
  const reviewOrderPath = isAdminOrderEntry ? "/take-order/review" : "/order-customer";

  const [items, setItems] = useState([]);
  const [cart, setCart] = useState([]);
  const [cartLoaded, setCartLoaded] = useState(false);
  const { reserveStock, reserving } = useReserveStock(token, setCart);
  const savedCatalogView = useMemo(() => getSavedCatalogView(), []);
  const [sort, setSort] = useState(savedCatalogView.sort);
  const [filters, setFilters] = useState(savedCatalogView.filters);
  const [currentPage, setCurrentPage] = useState(savedCatalogView.page);
  const restoredCatalogView = useRef(false);
  const dashboardRotation = useDashboardProductRotation(token);
  const rotationRanks = useMemo(
    () => buildProductRotationRanks(dashboardRotation),
    [dashboardRotation]
  );

  const productsPerPage = 12;

  // ─── LOAD CART ────────────────────────────────────

  useEffect(() => {
    try {
      const savedCart = localStorage.getItem("userCart");
      if (savedCart) {
        const parsedCart = JSON.parse(savedCart);
        if (Array.isArray(parsedCart)) setCart(parsedCart);
      }
    } catch (err) {
      console.error("Failed to parse cart:", err);
    } finally {
      setCartLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!cartLoaded) return;
    localStorage.setItem("userCart", JSON.stringify(cart));
  }, [cart, cartLoaded]);

  // ─── LOAD PRODUCTS ────────────────────────────────
  // FIX: Fetch from /orders/availability instead of /finished-goods.
  // This endpoint returns the same product list but enriched with:
  //   physical_stock  = raw warehouse quantity
  //   reserved_qty    = sum of all PENDING/CONFIRMED/PACKED orders
  //   display_stock   = min(product visible pairs, physical_stock - reserved_qty)
  const load = useCallback(async () => {
    const result = await api.getAvailability(token, {
      include_hidden: isAdminOrderEntry ? 1 : undefined,
    });
    setItems(result.data || []);
  }, [isAdminOrderEntry, token]);

  useEffect(() => {
    load().catch(console.error);
  }, [load]);

  useDataRefresh(load, "finished-goods-user");

  // ─── GROUP BY ARTICLE CODE ────────────────────────

  // Products on an active offer live exclusively on the Offers page.
  // They return here automatically when the offer expires or is removed.
  const catalogItems = useMemo(
    () => items.filter((item) => !isActiveOffer(item)),
    [items]
  );

  const groupedProducts = useMemo(() => {
    const groups = new Map();

    catalogItems.forEach((item) => {
      const baseCode = getArticleKey(item);

      if (!groups.has(baseCode)) groups.set(baseCode, []);
      groups.get(baseCode).push(item);
    });

    return Array.from(groups.values())
      .map((variants) => [...variants].sort(sortProductsByDisplayOrder))
      .sort((a, b) => sortProductGroupsByRotation(a, b, rotationRanks));
  }, [catalogItems, rotationRanks]);

  const sizes = [...new Set(catalogItems.map((i) => i.size).filter(Boolean))];
  const seriesList = useMemo(
    () =>
      [...new Set(catalogItems.map((item) => getSeriesName(item.sole_code)).filter(Boolean))].sort(
        (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" })
      ),
    [catalogItems]
  );

  // ─── FILTER & SORT ────────────────────────────────

  const filteredProducts = useMemo(() => {
    return groupedProducts
    
      .map((variants) =>
        variants.filter((item) => {
          const matchSearch =
            !filters.search ||
            item.name?.toLowerCase().includes(filters.search.toLowerCase()) ||
            item.article_code?.toLowerCase().includes(filters.search.toLowerCase());
            // console.log("Group sample:", groupedProducts[0]?.map(v => ({ name: v.name, available_qty: v.available_qty })));

          const matchSize = !filters.size || item.size === filters.size;
          const matchSeries =
            !filters.series.length || filters.series.includes(getSeriesName(item.sole_code));
          const matchCommission = matchesCommissionFilter(item, filters.commission);
          const matchNClassification = matchesProductNClassification(
            item,
            filters.nClassification
          );

          // FIX: Filter by available_qty (reserved-aware), not raw quantity
          const availableQty = getAvailableQty(item, user);
          const matchStock =
            filters.stock === "all"
              ? true
              : filters.stock === "low"
              ? availableQty > 0 && availableQty < 10
              : availableQty >= 10;
          const matchVisibility =
            !isAdminOrderEntry ||
            filters.visibility === "all" ||
            (filters.visibility === "hidden"
              ? Number(item.is_visible) !== 1
              : Number(item.is_visible) === 1);

          return matchSearch && matchSize && matchStock && matchVisibility && matchSeries && matchCommission && matchNClassification;
          
        })
      )
      .map((variants) => [...variants].sort(sortProductsByDisplayOrder))
      .filter((variants) => variants.some((v) => getAvailableQty(v, user) > 0))
      .sort((a, b) => {
        if (sort === "display") {
          return sortProductGroupsByRotation(a, b, rotationRanks);
        }

        const dateA = new Date(a[0]?.created_at || 0);
        const dateB = new Date(b[0]?.created_at || 0);
        return sort !== "oldest" ? dateB - dateA : dateA - dateB;
      });
  }, [groupedProducts, filters, isAdminOrderEntry, rotationRanks, sort, user]);
  const trackProductInterest = useProductInterestTracking({
    token,
    search: filters.search,
    resultCount: filteredProducts.reduce((sum, variants) => sum + variants.length, 0),
    surface: "OUR_PRODUCTS",
  });

  useEffect(() => {
    if (restoredCatalogView.current) setCurrentPage(1);
    restoredCatalogView.current = true;
  }, [filters, sort]);

  useEffect(() => {
    try {
      sessionStorage.setItem(
        CATALOG_VIEW_STORAGE_KEY,
        JSON.stringify({ filters, sort, page: currentPage })
      );
    } catch {
      // Keep browsing functional when browser storage is unavailable.
    }
  }, [currentPage, filters, sort]);

  // ─── PAGINATION ───────────────────────────────────

  const totalPages = Math.ceil(filteredProducts.length / productsPerPage);

  const paginatedProducts = filteredProducts.slice(
    (currentPage - 1) * productsPerPage,
    currentPage * productsPerPage
  );

  // ─── CART HELPERS ─────────────────────────────────

  const cartProductIds = useMemo(
    () => new Set(cart.map((c) => Number(c.finished_good_id))),
    [cart]
  );
  const cartByProductId = useMemo(
    () => new Map(cart.map((item) => [Number(item.finished_good_id), item])),
    [cart]
  );

  // ─── ADD TO CART ──────────────────────────────────

  const handleAddToCart = (product) => {
    trackProductInterest(product);
    // FIX: Guard against out-of-stock using available_qty, not quantity
    const availableQty = getAvailableQty(product, user);
    if (!product || availableQty <= 0) return;

    const productId = Number(product.id);

    // It is already visible on the card, where the +/- control changes it.
    if (cartProductIds.has(productId)) {
      // navigate("/order-customer");
      return;
    }

    const cartItem = {
      finished_good_id: productId,
      qty_ordered: 1,
      // Products with carton packaging begin in carton mode. Customers can
      // explicitly switch to pairs from the cart after acknowledging a warning.
      orderBy: Number(product.inner_boxes_per_outer_box) > 0 ? "cartons" : "pairs",

      product: {
        id: productId,
        name: product.name || "",
        article_code: product.article_code || "",
        color: product.color || "",
        size: product.size || "",
        image_url: product.image_url || "",
        unit: product.unit || "pcs",
        inner_boxes_per_outer_box: Number(product.inner_boxes_per_outer_box || 0),

        // Raw physical stock (for reference / admin use)
        quantity: Number(product.physical_stock ?? product.quantity ?? 0),

        // Store the user-visible stock so the cart page enforces the same ceiling.
        display_stock: availableQty,
        available_qty: availableQty,
      },
    };

    setCart((prev) => [...prev, cartItem]);
    
  };

  const handleCartQuantityChange = (product, quantity) => {
    const productId = Number(product.id);
    if (quantity < 1) {
      setCart((current) => current.filter((item) => Number(item.finished_good_id) !== productId));
      return;
    }
    const item = cartByProductId.get(productId);
    if (!item) return;
    const availablePairs = getAvailableQty(product, user);
    const pairsPerCarton = Number(product.inner_boxes_per_outer_box || 0);
    const maxQuantity =
      item.orderBy === "cartons" && pairsPerCarton > 0
        ? Math.floor(availablePairs / pairsPerCarton)
        : availablePairs;
    if (quantity > maxQuantity) return;
    setCart((current) =>
      current.map((cartItem) =>
        Number(cartItem.finished_good_id) === productId
          ? { ...cartItem, qty_ordered: quantity }
          : cartItem
      )
    );
  };

  const totalCartItems = cart.reduce(
    (sum, item) => sum + Number(item.qty_ordered || 0),
    0
  );

  // ─── PAGINATION BUTTONS ───────────────────────────

  const getPages = () => {
    const pages = [];
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) pages.push(i);
    } else {
      if (currentPage <= 4) {
        pages.push(1, 2, 3, 4, 5, "...", totalPages);
      } else if (currentPage >= totalPages - 3) {
        pages.push(1, "...", totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages);
      } else {
        pages.push(1, "...", currentPage - 1, currentPage, currentPage + 1, "...", totalPages);
      }
    }
    return pages;
  };

  // ─── JSX ──────────────────────────────────────────

  return (
    <div className="space-y-6 pb-6">
      <PageHeader
        eyebrow={isAdminOrderEntry ? "Field sales" : "Catalog"}
        title={isAdminOrderEntry ? "Take Customer Order" : "Browse Products"}
        description={
          isAdminOrderEntry
            ? "Browse the catalog with your customer, add products, and record their order."
            : "Select products and add to cart"
        }
        icon="finishedGoods"
      />

      {/* TOP BAR */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={reserving}
            onClick={() => navigate(reviewOrderPath)}
            className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-indigo-600 px-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <ShoppingCart size={18} aria-hidden="true" />
            Cart
            {totalCartItems > 0 && (
              <span className="rounded-full bg-indigo-800 px-2 py-0.5 text-xs tabular-nums">{totalCartItems}</span>
            )}
          </button>
          {canBook && (
            <button
              type="button"
              disabled={!cart.length || reserving}
              onClick={() => {
                if (window.confirm("Reserve the products in your cart for 48 hours?")) reserveStock(cart);
              }}
              aria-describedby="catalog-booking-help"
              className="inline-flex min-h-10 items-center gap-2 rounded-xl border border-indigo-200 bg-white px-3 text-sm font-semibold text-indigo-700 hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Clock size={16} aria-hidden="true" />
              {reserving ? "Reserving…" : "Reserve stock"}
            </button>
          )}
          {canBook && <p id="catalog-booking-help" className="w-full text-xs text-slate-600">{cart.length ? "Hold eligible products for 48 hours." : "Add products to enable reservations."}</p>}
        </div>

       <div className="flex justify-between gap-2">
  <button
    onClick={() => setSort((prev) => getNextSort(prev))}
    className={`flex px-4 py-2.5 border rounded-xl font-medium transition-all
    ${
      sort !== "oldest"
        ? "bg-red-600 text-white border-red-300"
        : "bg-red-500 text-white hover:bg-slate-50 border-slate-300"
    }`}
  >
    {getSortLabel(sort)}
  </button>
</div>
      </div>

      {/* FILTERS */}
    
        <SectionCard title="Filters">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <input
              type="text"
              placeholder="Search products..."
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
              className="border border-slate-300 rounded-xl px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            />

            <select
              value={filters.size}
              onChange={(e) => setFilters((f) => ({ ...f, size: e.target.value }))}
              className="border border-slate-300 rounded-xl px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            >
              <option value="">All Sizes</option>
              {sizes.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>

            <MultiSeriesFilter
              options={seriesList}
              values={filters.series}
              onChange={(series) => setFilters((current) => ({ ...current, series }))}
            />

            <select
              value={filters.stock}
              onChange={(e) => setFilters((f) => ({ ...f, stock: e.target.value }))}
              className="border border-slate-300 rounded-xl px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            >
              <option value="all">All Stock</option>
              <option value="available">In Stock</option>
              <option value="low">Low Stock</option>
            </select>

            {isAdminOrderEntry ? (
              <select
                value={filters.visibility}
                onChange={(e) =>
                  setFilters((current) => ({
                    ...current,
                    visibility: e.target.value,
                  }))
                }
                className="border border-slate-300 rounded-xl px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
              >
                <option value="all">Visible and hidden</option>
                <option value="visible">Visible products</option>
                <option value="hidden">Hidden products</option>
              </select>
            ) : null}

            <select
              value={filters.commission}
              onChange={(e) => setFilters((f) => ({ ...f, commission: e.target.value }))}
              className="border border-slate-300 rounded-xl px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            >
              <option value="all">All commission</option>
              <option value="commission">Percentage only</option>
              <option value="non_commission">Non commission only</option>
            </select>

            <NClassificationFilter
              value={filters.nClassification}
              onChange={(value) => setFilters((current) => ({ ...current, nClassification: value }))}
            />

            <button
              onClick={() =>
                setFilters(DEFAULT_FILTERS)
              }
              className="px-4 py-2 mx-10 bg-black text-white rounded-xl text-sm font-medium hover:bg-slate-200 transition-all"
            >
              Clear
            </button>
          </div>
        </SectionCard>

      {/* COUNT */}
      <div className="text-sm text-slate-600">
        <span className="font-semibold">{filteredProducts.length}</span> products found
      </div>

      {/* PRODUCTS GRID */}
      {paginatedProducts.length ? (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-5">
            {paginatedProducts.map((variants) => (
              <ProductCard
                key={variants.map((variant) => variant.id).join("-")}
                variants={variants}
                onAddToCart={handleAddToCart}
                onUpdateCartQuantity={handleCartQuantityChange}
                onProductInterest={trackProductInterest}
                cartByProductId={cartByProductId}
                reserving={reserving}
                user={user}
              />
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2 flex-wrap pt-4">
              <button
                onClick={() => setCurrentPage((p) => Math.max(p - 1, 1))}
                disabled={currentPage === 1}
                className="px-4 py-2 rounded-xl border bg-white hover:bg-slate-50 disabled:opacity-50 text-sm font-medium"
              >
                Previous
              </button>

              {getPages().map((page, index) =>
                page === "..." ? (
                  <span key={index} className="px-2 text-slate-400">
                    ...
                  </span>
                ) : (
                  <button
                    key={index}
                    onClick={() => setCurrentPage(page)}
                    className={`w-10 h-10 rounded-xl border text-sm font-semibold transition-all
                    ${
                      currentPage === page
                        ? "bg-indigo-500 text-white border-indigo-500"
                        : "bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                  >
                    {page}
                  </button>
                )
              )}

              <button
                onClick={() => setCurrentPage((p) => Math.min(p + 1, totalPages))}
                disabled={currentPage === totalPages}
                className="px-4 py-2 rounded-xl border bg-white hover:bg-slate-50 disabled:opacity-50 text-sm font-medium"
              >
                Next
              </button>
            </div>
          )}
        </>
      ) : (
        <EmptyState title="No products found" />
      )}
    </div>
  );
}
