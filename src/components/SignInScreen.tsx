import { LogIn, LogOut, ShieldAlert, Loader2 } from 'lucide-react';

interface SignInScreenProps {
  state: 'starting' | 'no-access' | 'error';
  message?: string;
  onTryAgain: () => void;
  onSignOut: () => void;
}

/** Shown while the app signs in through the Access Portal, or when it can't. */
export function SignInScreen({ state, message, onTryAgain, onSignOut }: SignInScreenProps) {
  return (
    <div className="min-h-screen w-full flex items-center justify-center bg-[#F0F4F8] px-4">
      <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl shadow-sm p-6 text-center space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-semibold tracking-wide text-slate-500 uppercase">Pahtama Group</p>
          <h1 className="text-lg font-semibold text-[#0F2C59]">Shaloot Noodle Activation</h1>
        </div>

        {state === 'starting' && (
          <div className="flex flex-col items-center gap-3 py-4 text-sm text-slate-600">
            <Loader2 className="w-6 h-6 animate-spin text-[#0F2C59]" />
            <span>Signing you in with the Access Portal...</span>
          </div>
        )}

        {state !== 'starting' && (
          <>
            <div className="flex flex-col items-center gap-2 py-2">
              <ShieldAlert className={`w-7 h-7 ${state === 'no-access' ? 'text-amber-500' : 'text-rose-500'}`} />
              <p className="text-sm text-slate-700 break-words">{message}</p>
            </div>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={onTryAgain}
                className="min-h-[40px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-[#0F2C59] hover:bg-[#1E3E62] rounded-lg cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                Try again
              </button>
              {state === 'no-access' && (
                <button
                  type="button"
                  onClick={onSignOut}
                  className="min-h-[40px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg cursor-pointer"
                >
                  <LogOut className="w-4 h-4" />
                  Sign in as someone else
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
