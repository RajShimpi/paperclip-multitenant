import { useEffect } from "react";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { NewAgentSetup } from "../components/new-agent/NewAgentSetup";
import { PersonalAgentDialog } from "../components/new-agent/PersonalAgentDialog";
import { useCompanyCapabilities } from "@/hooks/useCompanyCapabilities";
import { useNavigate } from "@/lib/router";

export function NewAgent() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const { capabilities, loading } = useCompanyCapabilities();
  const navigate = useNavigate();
  useEffect(() => {
    setBreadcrumbs([
      { label: "Agents", href: "/agents" },
      { label: "New agent" },
    ]);
  }, [setBreadcrumbs]);
  if (loading) return null;
  // Members cannot use the full company agent setup; they create a personal agent instead.
  if (selectedCompanyId && capabilities && !capabilities.can.createAgents && capabilities.can.createPersonalAgent) {
    return <PersonalAgentDialog companyId={selectedCompanyId} onClose={() => navigate("/agents")} />;
  }
  return <NewAgentSetup />;
}
