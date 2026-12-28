import { useEffect, useState } from 'react'
import { browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { Fingerprint } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { apiClient, type PasskeyStatus } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'

export function PasskeySettings() {
  const { t } = useTranslation()
  const { addToast } = useToast()
  const [status, setStatus] = useState<PasskeyStatus>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const supported = browserSupportsWebAuthn()

  useEffect(() => {
    let active = true
    apiClient.passkeyStatus().then(value => {
      if (active) setStatus(value)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [])

  const update = async (action: () => Promise<PasskeyStatus>) => {
    setBusy(true)
    try {
      setStatus(await action())
      addToast(t('passkey.saved'), 'success')
    } catch {
      addToast(t('passkey.failed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex items-start gap-3 border-b pb-6">
      <div className="mt-0.5 rounded-lg bg-muted-foreground/10 p-2 text-muted-foreground">
        <Fingerprint className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="font-bold tracking-tight">{t('passkey.title')}</h3>
            <p className="text-sm text-muted-foreground">
              {!supported ? t('passkey.unsupported') : failed ? t('passkey.failed') :
                !status ? t('common.loading') : t('passkey.description')}
            </p>
          </div>
          <Switch aria-label={t('passkey.title')} checked={!!status?.enabled}
            disabled={!status?.registered || busy}
            onCheckedChange={enabled => update(() => apiClient.togglePasskey(enabled))} />
        </div>
        {status?.registered ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => {
            if (window.confirm(t('passkey.confirm'))) void update(apiClient.removePasskey)
          }}>{t('passkey.remove')}</Button>
        ) : (
          <Button size="sm" disabled={!supported || !status || busy}
            onClick={() => update(apiClient.registerPasskey)}>{t('passkey.add')}</Button>
        )}
      </div>
    </section>
  )
}
