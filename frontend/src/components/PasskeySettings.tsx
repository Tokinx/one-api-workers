import { useEffect, useState } from 'react'
import { browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { Fingerprint, Plus, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { apiClient, type PasskeySettings as Settings } from '@/api/client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/components/ui/use-toast'

export function PasskeySettings() {
  const { t } = useTranslation()
  const { addToast } = useToast()
  const [status, setStatus] = useState<Settings>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [name, setName] = useState('')
  const supported = browserSupportsWebAuthn()
  const trimmed = name.trim()
  const duplicate = status?.keys.some(key => key.name.toLowerCase() === trimmed.toLowerCase())

  useEffect(() => {
    let active = true
    apiClient.listPasskeys().then(value => {
      if (active) setStatus(value)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [reload])

  const update = async (action: () => Promise<Settings>) => {
    setBusy(true)
    try {
      setStatus(await action())
      addToast(t('passkey.saved'), 'success')
      return true
    } catch {
      addToast(t('passkey.failed'), 'error')
      return false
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
              {failed ? t('passkey.failed') : !supported ? t('passkey.unsupported') :
                !status ? t('common.loading') : t('passkey.description')}
            </p>
          </div>
          <Switch aria-label={t('passkey.title')} checked={!!status?.enabled}
            disabled={!status?.registered || busy}
            onCheckedChange={enabled => update(() => apiClient.togglePasskey(enabled))} />
        </div>
        {failed && (
          <Button size="sm" variant="outline" onClick={() => {
            setFailed(false)
            setReload(value => value + 1)
          }}>{t('common.refresh')}</Button>
        )}
        {status?.registered && (
          <ul className="divide-y rounded-lg border px-3">
            {status.keys.map(key => (
              <li key={key.id} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 break-all text-sm font-medium" dir="auto">{key.name}</span>
                <Button size="sm" variant="ghost" className="shrink-0 text-destructive" disabled={busy}
                  aria-label={`${t('passkey.remove')} ${key.name}`}
                  onClick={() => {
                    const message = status.keys.length === 1 ? 'passkey.confirmLast' : 'passkey.confirm'
                    if (window.confirm(t(message, { name: key.name }))) {
                      void update(() => apiClient.removePasskey(key.id))
                    }
                  }}>
                  <Trash2 />{t('passkey.remove')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {supported && status && (
          <form className="space-y-2" onSubmit={async event => {
            event.preventDefault()
            if (!trimmed || duplicate || busy) return
            if (await update(() => apiClient.registerPasskey(trimmed))) setName('')
          }}>
            <label htmlFor="passkey-name" className="text-sm font-medium">{t('passkey.name')}</label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input id="passkey-name" className="sm:max-w-xs" required maxLength={64}
                placeholder={t('passkey.placeholder')} value={name} disabled={busy}
                aria-invalid={!!duplicate} aria-describedby="passkey-hint"
                onChange={event => setName(event.target.value)} />
              <Button type="submit" disabled={busy || !trimmed || duplicate}>
                <Plus />{t('passkey.add')}
              </Button>
            </div>
            <p id="passkey-hint" className={duplicate ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>
              {t(duplicate ? 'passkey.duplicate' : 'passkey.nameHint')}
            </p>
          </form>
        )}
      </div>
    </section>
  )
}
