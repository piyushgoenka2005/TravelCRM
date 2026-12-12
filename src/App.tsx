import { Navigate, Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { ConnectorsPage } from "./pages/ConnectorsPage";
import { MetaSearchPage } from "./pages/MetaSearchPage";
import { PriceWatchPage } from "./pages/PriceWatchPage";

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<MetaSearchPage />} />
        <Route path="/price-watch" element={<PriceWatchPage />} />
        <Route path="/connectors" element={<ConnectorsPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Layout>
  );
}
