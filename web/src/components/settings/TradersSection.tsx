'use client';

import { useState } from 'react';
import { Card, CardHeader, CardTitle, CardContent, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { parseTraderListInput } from '@/lib/traders';

interface TradersSectionProps {
  traders: string[];
  traderLabels: Record<string, string>;
  onChange: (traders: string[]) => void;
}

export function TradersSection({ traders, traderLabels, onChange }: TradersSectionProps) {
  const [newTrader, setNewTrader] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [checkingInactive, setCheckingInactive] = useState(false);

  const handleAdd = () => {
    const candidates = parseTraderListInput(newTrader);

    if (candidates.length === 0) {
      setError(
        'Enter a valid 0x address, or paste a comma-separated / JSON list'
      );
      return;
    }

    const existing = new Set(traders.map((t) => t.toLowerCase()));
    const toAdd = candidates.filter((addr) => !existing.has(addr));

    if (toAdd.length === 0) {
      setError(
        candidates.length === 1
          ? 'Trader already in list'
          : 'All pasted addresses are already in the list'
      );
      return;
    }

    onChange([...traders, ...toAdd]);
    setNewTrader('');
    setError('');
  };

  const handleRemove = (address: string) => {
    onChange(traders.filter((t) => t.toLowerCase() !== address.toLowerCase()));
  };

  const handleExport = () => {
    const body = traders.join('\n') + (traders.length ? '\n' : '');
    const blob = new Blob([body], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `traders-${new Date().toISOString().slice(0, 10)}.txt`;
    link.click();
    URL.revokeObjectURL(url);
    setNote(`Exported ${traders.length} trader${traders.length === 1 ? '' : 's'}.`);
    setError('');
  };

  const handleRemoveAll = () => {
    if (traders.length === 0) return;
    const ok = window.confirm(
      `Remove all ${traders.length} traders from the list? Save Settings to apply.`
    );
    if (!ok) return;
    onChange([]);
    setNote('Removed all traders. Save Settings to apply.');
    setError('');
  };

  const handleRemoveInactive = async () => {
    if (traders.length === 0 || checkingInactive) return;
    setCheckingInactive(true);
    setError('');
    setNote('Checking trades from the last 7 days…');
    try {
      const res = await fetch('/api/traders/inactive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ addresses: traders }),
      });
      const data = (await res.json()) as {
        inactive?: string[];
        unknown?: string[];
        error?: string;
      };
      if (!res.ok) {
        setNote('');
        setError(data.error || 'Could not check trader activity');
        return;
      }
      const inactive = new Set((data.inactive || []).map((a) => a.toLowerCase()));
      const unknown = data.unknown?.length || 0;
      if (inactive.size === 0) {
        setNote(
          unknown
            ? `No inactive traders found. ${unknown} could not be checked and were kept.`
            : 'Every trader has a trade in the last 7 days.'
        );
        return;
      }
      const ok = window.confirm(
        `Remove ${inactive.size} trader${inactive.size === 1 ? '' : 's'} with no trade in the last 7 days?` +
          (unknown ? ` ${unknown} could not be checked and will be kept.` : '') +
          ' Save Settings to apply.'
      );
      if (!ok) {
        setNote('No traders removed.');
        return;
      }
      onChange(traders.filter((t) => !inactive.has(t.toLowerCase())));
      setNote(
        `Removed ${inactive.size} inactive trader${inactive.size === 1 ? '' : 's'}. Save Settings to apply.`
      );
    } catch {
      setNote('');
      setError('Could not check trader activity');
    } finally {
      setCheckingInactive(false);
    }
  };

  const getLabel = (address: string): string | null => {
    const label = traderLabels[address.toLowerCase()];
    return label || null;
  };

  const truncateAddress = (address: string): string => {
    return `${address.slice(0, 8)}...${address.slice(-6)}`;
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Traders to Copy</CardTitle>
        <CardDescription>
          Managed only from this dashboard (stored in MongoDB). Paste one address
          or a comma-separated list.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          {traders.length === 0 ? (
            <p className="text-sm text-muted-foreground">No traders configured</p>
          ) : (
            traders.map((address) => {
              const label = getLabel(address);
              return (
                <div
                  key={address}
                  className="flex items-center justify-between p-3 bg-muted/50 rounded-lg"
                >
                  <div className="flex items-center gap-3">
                    <code className="text-sm font-mono">{truncateAddress(address)}</code>
                    {label && <Badge variant="secondary">{label}</Badge>}
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href={`https://polymarket.com/profile/${address}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-blue-500 hover:underline"
                    >
                      View
                    </a>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => handleRemove(address)}
                      className="text-red-500 hover:text-red-600 hover:bg-red-500/10"
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex gap-2">
          <div className="flex-1">
            <Input
              placeholder="0x… or paste 0xaaa,0xbbb,0xccc"
              value={newTrader}
              onChange={(e) => {
                setNewTrader(e.target.value);
                setError('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAdd();
                }
              }}
              error={error}
            />
          </div>
          <Button onClick={handleAdd}>Add</Button>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExport}
            disabled={traders.length === 0}
          >
            Export
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRemoveInactive}
            disabled={traders.length === 0 || checkingInactive}
          >
            {checkingInactive ? 'Checking…' : 'Remove inactive'}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            onClick={handleRemoveAll}
            disabled={traders.length === 0}
          >
            Remove all
          </Button>
        </div>

        {note && <p className="text-xs text-muted-foreground">{note}</p>}

        <p className="text-xs text-muted-foreground">
          {traders.length} trader{traders.length !== 1 ? 's' : ''} configured ·
          inactive means no trade in the last 7 days ·
          commas, spaces, newlines, or a JSON array all work
        </p>
      </CardContent>
    </Card>
  );
}
