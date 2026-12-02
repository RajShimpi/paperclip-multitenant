import { useState } from "react";
import { useCompany } from "../context/CompanyContext";
import { ExternalAgentInviteDialog } from "./new-agent/ExternalAgentInviteDialog";
import { useNavigate } from "@/lib/router";
import { useDialog } from "../context/DialogContext";
import { AgentBasicsDialog } from "./new-agent/AgentBasicsDialog";
import { PersonalAgentDialog } from "./new-agent/PersonalAgentDialog";
import { useCompanyCapabilities } from "@/hooks/useCompanyCapabilities";

export function NewAgentDialog() {
  const { newAgentOpen, closeNewAgent } = useDialog();
  const { selectedCompanyId } = useCompany();
  if (!newAgentOpen) return null;
  return <NewAgentDialogContent key={selectedCompanyId} companyId={selectedCompanyId} onClose={closeNewAgent} />;
}

function NewAgentDialogContent({ companyId, onClose }: { companyId: string | null; onClose: () => void }) {
  const navigate = useNavigate();
  const [invite, setInvite] = useState(false);
  const { capabilities, loading } = useCompanyCapabilities();
  // Wait to know who this is, so a Member never mounts the full company setup.
  if (loading) return null;
  // Members cannot use the full company agent setup; they create a personal agent instead.
  if (companyId && capabilities && !capabilities.can.createAgents && capabilities.can.createPersonalAgent) {
    return <PersonalAgentDialog companyId={companyId} onClose={onClose} />;
  }
  if (invite && companyId) return <ExternalAgentInviteDialog companyId={companyId} onClose={onClose} onBack={() => setInvite(false)} />;
  return (
    <AgentBasicsDialog
      open
      onClose={onClose}
      onInvite={companyId ? () => setInvite(true) : undefined}
      onContinue={(basics) => {
        onClose();
        navigate(`/agents/new?${new URLSearchParams(basics)}`);
      }}
    />
  );
}
