import { Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { ConnectorsPage } from "./pages/ConnectorsPage";
import { HomePage } from "./pages/HomePage";
import { MetaSearchPage } from "./pages/MetaSearchPage";
import { PnrDetailPage } from "./pages/PnrDetailPage";
import { PriceWatchPage } from "./pages/PriceWatchPage";

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/search" element={<MetaSearchPage />} />
        <Route path="/bookings/price-watch" element={<PriceWatchPage />} />
        <Route path="/bookings/pnr/:pnr" element={<PnrDetailPage />} />
        <Route path="/price-watch" element={<PriceWatchPage />} />
        <Route path="/connectors" element={<ConnectorsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}
