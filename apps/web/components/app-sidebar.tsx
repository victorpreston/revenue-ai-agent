"use client"

import Link from "next/link"
import Logo from "@/components/Logo"

import * as React from "react"
import {
  IconAlertTriangle,
  IconBell,
  IconChartLine,
  IconDashboard,
  IconHelp,
  IconMessageChatbot,
  IconSettings,
} from "@tabler/icons-react"

import { NavMain } from "@/components/nav-main"
import { NavSecondary } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarTrigger,
} from "@/components/ui/sidebar"

const data = {
  user: {
    name: "RevAgent Admin",
    email: "admin@revagent.local",
    avatar: "",
  },
  navMain: [
    {
      title: "Dashboard",
      url: "/dashboard",
      icon: IconDashboard,
    },
    {
      title: "Chat",
      url: "/chat",
      icon: IconMessageChatbot,
    },
    {
      title: "Insights",
      url: "/insights",
      icon: IconAlertTriangle,
    },
    {
      title: "Forecasts",
      url: "/forecasts",
      icon: IconChartLine,
    },
    {
      title: "Approvals",
      url: "/approvals",
      icon: IconBell,
    },
  ],
  navSecondary: [
    {
      title: "Settings",
      url: "/settings",
      icon: IconSettings,
    },
    {
      title: "Get Help",
      url: "/help",
      icon: IconHelp,
    },
  ],
}

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader className="pb-0 pt-5">
        <div className="flex items-center justify-between px-3 pb-1">
          <Link href="/dashboard" className="flex items-center hover:no-underline" aria-label="RevAgent dashboard">
            <Logo height={30} />
          </Link>
          <SidebarTrigger className="text-muted-foreground hover:text-foreground hover:bg-black/5" />
        </div>
        <div className="mx-3 mt-4 border-b border-sidebar-border" />
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={data.navMain} />
        <NavSecondary items={data.navSecondary} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={data.user} />
      </SidebarFooter>
    </Sidebar>
  )
}
