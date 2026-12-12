import { Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout";
import { BookingsPage } from "./pages/BookingsPage";
import { CustomersPage } from "./pages/CustomersPage";
import { DashboardPage } from "./pages/DashboardPage";
import { LedgerPage } from "./pages/LedgerPage";
import { MetaSearchPage } from "./pages/MetaSearchPage";
import { PriceWatchPage } from "./pages/PriceWatchPage";

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/search" element={<MetaSearchPage />} />
        <Route path="/price-watch" element={<PriceWatchPage />} />
        <Route path="/bookings" element={<BookingsPage />} />
        <Route path="/customers" element={<CustomersPage />} />
        <Route path="/ledger" element={<LedgerPage />} />
      </Routes>
    </Layout>
  );
}
