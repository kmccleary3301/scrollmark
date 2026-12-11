import { Component } from 'preact';
import { IconExclamationCircle } from '@tabler/icons-preact';
import { Button, Callout } from '@/components/ui';
import { Trans } from '@/i18n';
import logger from '@/utils/logger';

export class ErrorBoundary extends Component {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: string } {
    return { error: error.message };
  }

  componentDidCatch(error: Error) {
    logger.error(error.message, error);
  }

  render() {
    if (this.state.error) {
      return (
        <div role="alert" class="w-full max-w-xl space-y-3" aria-live="assertive">
          <Callout tone="danger" icon={<IconExclamationCircle size={18} />}>
            <div class="space-y-1">
              <h3 class="font-semibold text-sm-fg">
                <Trans ns="common" i18nKey="Something went wrong." />
              </h3>
              <p class="break-words text-ui-sm text-sm-fg">
                <Trans ns="common" i18nKey="Error:" /> {this.state.error}
              </p>
            </div>
          </Callout>
          <Button variant="secondary" onClick={() => this.setState({ error: null })}>
            Try again
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}
