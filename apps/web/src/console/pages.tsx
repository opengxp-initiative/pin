import type { ReactNode } from 'react';
import type { PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { ApiKeys } from '../ApiKeys';
import { AuditReview } from '../AuditReview';
import { BudgetAdmin } from '../BudgetAdmin';
import { BudgetsTeams } from '../BudgetsTeams';
import { EmailAdmin } from '../EmailAdmin';
import { GovernanceAdmin } from '../GovernanceAdmin';
import { McpAdmin } from '../McpAdmin';
import { ModelRegistry } from '../ModelRegistry';
import { PrivacyAdmin } from '../privacy/PrivacyAdmin';
import { RetentionAdmin } from '../RetentionAdmin';
import { ScimTokens } from '../ScimTokens';
import { OidcProvidersPage } from './OidcProvidersPage';
import { QualificationReports } from './QualificationReports';
import { SessionLifetimeAdmin } from '../SessionLifetimeAdmin';
import { UncertainEmail } from '../UncertainEmail';
import { ActivityPage } from './activity/ActivityPage';
import { GroupsPage } from './groups/GroupsPage';
import { HomePage } from './home/HomePage';
import { PeoplePage } from './people/PeoplePage';
import { ModelAccessPage, PrivateChatPage, ToolsPage } from './policy/PolicyPages';

export interface PageProps {
  api: PinApi;
  state: WorkspaceState;
  // Opens another console page, such as Home's "Review" link to a use case.
  openPage: (id: string) => void;
}

// What each console page shows, by page id (see catalog.ts). Several pages combine two existing panels.
export const views: Record<string, (props: PageProps) => ReactNode> = {
  home: props => <HomePage {...props} />,
  people: props => <PeoplePage {...props} />,
  groups: props => <GroupsPage {...props} />,
  'sign-in': props => (
    <>
      <OidcProvidersPage {...props} />
      <SessionLifetimeAdmin {...props} />
    </>
  ),
  provisioning: props => <ScimTokens {...props} />,
  'model-access': props => <ModelAccessPage {...props} />,
  tools: props => <ToolsPage {...props} />,
  'private-chat': props => <PrivateChatPage {...props} />,
  models: props => <ModelRegistry {...props} />,
  budgets: props => (
    <>
      <BudgetsTeams {...props} />
      <BudgetAdmin {...props} />
    </>
  ),
  usecases: props => <GovernanceAdmin {...props} />,
  'qualification-reports': props => <QualificationReports {...props} />,
  'audit-review': props => <AuditReview {...props} />,
  activity: props => <ActivityPage {...props} />,
  retention: props => <RetentionAdmin {...props} />,
  privacy: props => <PrivacyAdmin {...props} />,
  'api-keys': props => <ApiKeys {...props} />,
  mcp: props => <McpAdmin {...props} />,
  email: props => (
    <>
      <EmailAdmin {...props} />
      <UncertainEmail {...props} />
    </>
  ),
};
