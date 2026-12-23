import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface Props {
  children: React.ReactNode;
}

interface State {
  hasError: boolean;
  errorMessage: string;
}

export default class ErrorBoundary extends React.Component<Props, State> {
  state: State = {
    hasError: false,
    errorMessage: 'Une erreur inattendue s’est produite.',
  };
  declare props: Props;

  constructor(props: Props) {
    super(props);
  }

  static getDerivedStateFromError(error: Error): State {
    const isChunkError =
      error?.name === 'ChunkLoadError' ||
      /loading chunk|dynamically imported module|failed to fetch/i.test(error?.message || '');
    return {
      hasError: true,
      errorMessage: isChunkError
        ? 'Une nouvelle version de l’application est disponible. Veuillez actualiser la page.'
        : (error?.message || 'Une erreur inattendue s’est produite.'),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('ErrorBoundary caught a runtime error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-20 h-20 bg-red-500/10 rounded-full flex items-center justify-center mb-6">
            <AlertTriangle className="w-10 h-10 text-red-500" />
          </div>
          <h1 className="text-2xl font-bold text-white mb-4">Erreur Système</h1>
          <p className="text-slate-400 max-w-md mb-8">{this.state.errorMessage}</p>
          <button
            onClick={() => window.location.reload()}
            className="flex items-center gap-2 px-6 py-3 bg-slate-800 text-white rounded-xl hover:bg-slate-700 transition-colors"
          >
            <RefreshCw className="w-4 h-4" />
            Actualiser l’application
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}
