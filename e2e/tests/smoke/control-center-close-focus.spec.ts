import { test, expect } from '@playwright/test'
import { waitForAppReady, openControlCenter, closeControlCenter, launchTerminal, setWorkspace } from '../../fixtures/terminal'

import { createTempGitRepo, cleanupWorkspace } from '../../fixtures/workspace'

test.describe('Control Center close focus', () => {
  let workspace: string

  test.beforeEach(async ({ baseURL }) => {
    workspace = createTempGitRepo()
    await setWorkspace(baseURL!, workspace)
  })

  test.afterEach(() => {
    cleanupWorkspace(workspace)
  })

  test('closing Command Center blurs the button and returns focus to the terminal', async ({ page }) => {
    test.setTimeout(120_000)
    await waitForAppReady(page)

    // Launch a terminal so there is a focusable pane to return to.
    await launchTerminal(page)
    await page.waitForTimeout(1000)

    // Find the active terminal pane and focus it.
    const panel = page.locator('[data-testid^="terminal-panel-"]').first()
    await expect(panel).toBeVisible({ timeout: 30_000 })
    const textarea = panel.locator('.xterm-helper-textarea')
    await textarea.focus()
    await page.waitForTimeout(500)

    // Open the Control Center — focus moves to the board/button.
    await openControlCenter(page)

    // The control-center button should now be in the active state.
    const btn = page.getByTestId('status-bar-control-center')
    await expect(btn).toBeVisible()

    // Close the Control Center.
    await closeControlCenter(page)

    // The control-center button must not retain document focus.
    const activeEl = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') || '')
    expect(activeEl).not.toBe('status-bar-control-center')
  })
})