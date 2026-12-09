import { useEffect, useState } from "react";
import type { Order } from "../types";
import { Link, useSearchParams } from "react-router-dom";
import { useCart } from "../context/CartContext";
import { statusColors } from "../assets/assets";
import Loading from "../components/Loading";
import { CalendarIcon, ChevronRightIcon, PackageIcon } from "lucide-react";
import api from "../config/api";
import toast from "react-hot-toast";


const MyOrders = () => {
  const currency = import.meta.env.VITE_CURRENCY_SYMBOL || "$";

  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState("all");
  const [searchParams, setSearchParams] = useSearchParams();

  const tabs = [
    { value: "all", label: "Todos" },
    { value: "preparing", label: "En preparación" },
    { value: "shipping", label: "En reparto" },
    { value: "delivered", label: "Entregados" },
  ];

  const { clearCart } = useCart();

  const fetchOrders = async () => {
    setLoading(true)
    try {
      const params = activeTab !== "all" ? `?status=${activeTab}` : "";
      const { data } = await api.get(`/orders${params}`)
      setOrders(data.orders)
    } catch (error: any) {
      toast.error(error.response?.data?.message || error?.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const clearCartOnReturn = searchParams.get("clearCart") === "true";
    const orderId = searchParams.get("order_id") || searchParams.get("external_reference");
    const paymentId = searchParams.get("payment_id") || searchParams.get("collection_id");
    const paymentStatus = searchParams.get("status") || searchParams.get("collection_status");

    if (clearCartOnReturn) {
      clearCart();
    }

    const loadOrders = async () => {
      let paymentConfirmed = false;
      if (orderId && paymentId && paymentStatus === "approved") {
        try {
          await api.post(`/orders/${encodeURIComponent(orderId)}/confirm-payment`, { paymentId });
          paymentConfirmed = true;
        } catch (error: any) {
          toast.error(error.response?.data?.message || error?.message || "Unable to confirm payment");
        }
      }

      if (clearCartOnReturn && (!orderId || paymentConfirmed || paymentStatus !== "approved")) {
        setSearchParams({}, { replace: true });
      }

      await fetchOrders();
    };

    void loadOrders();
  }, [activeTab])


  return (
    <div className="min-h-screen bg-app-cream mb-20">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <h1 className="text-2xl font-semibold text-app-green mb-6">Mis Pedidos</h1>

        {/** Tabs */}
        <div className="flex gap-2 mb-6 overflow-x-auto pb-2">
          {tabs.map((tab) => (
            <button
              key={tab.value}
              onClick={() => setActiveTab(tab.value)}
              className={`px-4 py-2 text-sm font-medium rounded-xl whitespace-nowrap transition-colors ${activeTab === tab.value ? "bg-app-green text-white" : "bg-white text-app-text-light hover:bg-app-cream"}`}>
              {tab.label}
            </button>
          ))}
        </div>

        {/** Orders List */}
        {loading ? (
          <Loading />
        ) : orders.length === 0 ? (
          <div className="text-center py-16">
            <PackageIcon className="size-16 text-app-border mx-auto mb-4" />
            <h2 className="text-lg font-medium text-app-green mb-2">Aun no realizaste pedidos</h2>
            <p className="text-sm text-app-text-light mb-4">Busca el producto que necesitas y hace tu pedido para empezar a disfrutar!</p>
            <Link to="/products" className="inline-flex px-4 py-2 bg-app-green text-white text-sm rounded-lg">
              Hace tu primer pedido!
            </Link>
          </div>
        ) : (
          <div className="space-y-4">
            {orders.map((order) => (
              <Link key={order.id} to={`/orders/${order.id}`} className="block max-w-4xl bg-white rounded-2xl p-5 hover:shadow transition-all" >
                {/** Order ID, Date & Status */}
                <div className="flex items-start justify-between mb-3">
                  {/** Left */}
                  <div >
                    <p className="text-sm font-medium text-app-green">Pedido #{order.id.slice(-8).toUpperCase()}</p>
                    <div className="flex items-center gap-2 mt-1">
                      <CalendarIcon className="size-3 text-app-text-light" />
                      <span className="text-xs text-app-text-light">{new Date(order.createdAt).toLocaleDateString("es-AR", { month: "short", day: "numeric", year: "numeric" })}</span>
                    </div>
                  </div>
                  {/** Right */}
                  <div className="flex items-center gap-2">
                    <span className={`px-4 py-1 text-xs font-medium rounded-full ${statusColors[order.status] || "bg-gray-100 text-gray-700"}`}>
                      {order.status}
                    </span>
                    <ChevronRightIcon className="size-4 text-app-text-light" />
                  </div>
                </div>

                {/** Item Thumbnails */}
                <div className="flex items-center gap-2 mb-3 ">
                  {order.items.slice(0, 4).map((item, i) => (
                    <img key={i} src={item.image} alt={item.name} className="size-12 sm:size-16 rounded-lg object-cover border border-app-border" />

                  ))}
                  {order.items.length > 4 && (
                    <div className="size-12  sm:size-16 rounded-lg bg-app-cream flex-center text-xs font-semibold text-app-text-light">
                      +{order.items.length - 4}
                    </div>
                  )}
                </div>
                {/** Total Items & Price */}
                <div className="flex justify-between items-center pt-3 text-sm">
                  <span className="text-app-text-light">{order.items.length} items</span>
                  <span className="font-semibold text-app-green">{currency}{order.total.toFixed(0)}</span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export default MyOrders