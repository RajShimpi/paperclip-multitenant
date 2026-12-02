import { useQuery } from "@tanstack/react-query";
import { multitenantApi, multitenantKeys, type CompanyCapabilities } from "@/api/multitenant";
import { useCompany } from "@/context/CompanyContext";

/**
 * What the signed-in person can do in the selected company. Navigation and page chrome
 * use it to hide what the person cannot use. The server still enforces every action, so
 * a stale or missing answer can only hide or show a link, never grant access.
 */
export function useCompanyCapabilities(): { capabilities: CompanyCapabilities | null; loading: boolean } {
  const { selectedCompanyId } = useCompany();
  const query = useQuery({
    queryKey: selectedCompanyId ? multitenantKeys.capabilities(selectedCompanyId) : ["multitenant", "capabilities", "none"],
    queryFn: () => multitenantApi.capabilities(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
    staleTime: 30_000,
    retry: false,
  });
  return { capabilities: query.data ?? null, loading: query.isLoading };
}
