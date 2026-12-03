import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { BillStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { calculateOrderTotals } from '../common/domain/order-calculations';

const billSelect = {
  id: true,
  billNumber: true,
  status: true,
  customerName: true,
  printedAt: true,
  closedAt: true,
  tableClosedAt: true,
  createdAt: true,
  updatedAt: true,
  tableId: true,
  table: { select: { id: true, tableNumber: true } },
  orders: {
    select: {
      id: true,
      orderNumber: true,
      subtotal: true,
      discountAmount: true,
      taxAmount: true,
      totalAmount: true,
      status: true,
      paymentStatus: true,
      customer: { select: { name: true } },
      items: { select: { id: true, orderId: true, menuItemId: true, itemName: true, quantity: true, unitPrice: true, totalAmount: true, notes: true } },
      payments: { where: { status: 'COMPLETED' }, select: { id: true, method: true, amount: true, referenceNumber: true } },
    },
  },
} satisfies Prisma.BillSelect;

@Injectable()
export class BillsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(tenantId: string, status?: BillStatus) {
    const bills = await this.prisma.bill.findMany({
      where: { tenantId, ...(status ? { status } : {}) },
      select: billSelect,
      orderBy: { createdAt: 'desc' },
    });
    return bills.map((bill) => this.present(bill));
  }

  async get(id: string, tenantId: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { tenantId, OR: [{ id }, { orders: { some: { id } } }] },
      select: billSelect,
    });
    if (!bill) throw new NotFoundException('Bill not found');
    return this.present(bill);
  }

  async markPrinted(id: string, tenantId: string, expectedUpdatedAt: string) {
    const expectedDate = new Date(expectedUpdatedAt);
    if (!Number.isFinite(expectedDate.getTime())) throw new BadRequestException('Bill print timestamp is invalid');
    const bill = await this.prisma.bill.findFirst({ where: { tenantId, OR: [{ id }, { orders: { some: { id } } }] }, select: { id: true } });
    if (!bill) throw new NotFoundException('Bill not found');
    // A stale receipt must not mark newly added bill contents as printed.
    await this.prisma.bill.updateMany({ where: { id: bill.id, tenantId, updatedAt: expectedDate }, data: { printedAt: new Date() } });
    return this.get(bill.id, tenantId);
  }

  async updateCustomerName(id: string, customerName: string, tenantId: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { tenantId, OR: [{ id }, { orders: { some: { id } } }] },
      select: { id: true, status: true },
    });
    if (!bill) throw new NotFoundException('Bill not found');
    if (bill.status !== 'OPEN') throw new BadRequestException('A settled bill cannot be changed');
    await this.prisma.bill.updateMany({
      where: { id: bill.id, tenantId, status: 'OPEN' },
      data: { customerName: customerName.trim() || null, printedAt: null },
    });
    return this.get(bill.id, tenantId);
  }

  async updateItems(id: string, items: Array<{ orderId: string; itemId: string; quantity?: number; remove?: boolean }>, tenantId: string) {
    const billId = await this.prisma.$transaction(async (tx) => {
      const bill = await tx.bill.findFirst({
        where: { tenantId, OR: [{ id }, { orders: { some: { id } } }] },
        select: {
          id: true,
          status: true,
          orders: {
            select: {
              id: true,
              status: true,
              paymentStatus: true,
              subtotal: true,
              discountAmount: true,
              taxAmount: true,
              items: true,
            },
          },
        },
      });
      if (!bill) throw new NotFoundException('Bill not found');
      if (bill.status !== 'OPEN') throw new BadRequestException('A settled bill cannot be changed');
      if (new Set(items.map((item) => item.itemId)).size !== items.length) {
        throw new BadRequestException('An item can only be included once in an edit');
      }

      const changedQuantities = new Map<string, Map<string, number>>();
      for (const input of items) {
        if (input.remove !== true && (!Number.isInteger(input.quantity) || input.quantity! < 1)) {
          throw new BadRequestException('Item quantities must be whole numbers of at least 1');
        }
        const order = bill.orders.find((entry) => entry.id === input.orderId);
        if (!order || order.status !== 'SERVED' || order.paymentStatus !== 'UNPAID') {
          throw new BadRequestException('Only served, unpaid orders can be edited');
        }
        const item = order.items.find((entry) => entry.id === input.itemId);
        if (!item) throw new BadRequestException('Order item not found');
        const quantity = input.remove === true ? 0 : input.quantity!;
        await tx.orderItem.update({
          where: { id: item.id },
          data: {
            quantity,
            totalAmount: quantity === 0 ? 0 : quantity * Number(item.unitPrice) - Number(item.discountAmount),
          },
        });
        const quantities = changedQuantities.get(order.id) ?? new Map<string, number>();
        quantities.set(item.id, quantity);
        changedQuantities.set(order.id, quantities);
      }

      for (const order of bill.orders) {
        const quantities = changedQuantities.get(order.id);
        if (!quantities) continue;
        const totals = calculateOrderTotals({
          items: order.items.map((item) => ({
            quantity: quantities.get(item.id) ?? Number(item.quantity),
            unitPrice: Number(item.unitPrice),
          })),
          discountAmount: Number(order.discountAmount),
          taxEnabled: Number(order.taxAmount) > 0,
        });
        await tx.order.update({ where: { id: order.id }, data: totals });
      }
      await tx.bill.update({ where: { id: bill.id }, data: { printedAt: null } });
      return bill.id;
    });
    return this.get(billId, tenantId);
  }

  async close(id: string, tenantId: string) {
    const billId = await this.prisma.$transaction(async (tx) => {
      // Accept an order id too, like get() and markPrinted(), so a receipt
      // opened from an order can be closed without resolving the bill first.
      const bill = await tx.bill.findFirst({ where: { tenantId, OR: [{ id }, { orders: { some: { id } } }] }, select: { id: true, tableId: true, status: true, tableClosedAt: true } });
      if (!bill) throw new NotFoundException('Bill not found');
      if (bill.tableId) {
        // Match order creation's table lock so a new customer gets a fresh bill.
        await tx.$queryRaw(Prisma.sql`SELECT id FROM RestaurantTable WHERE id = ${bill.tableId} AND tenantId = ${tenantId} FOR UPDATE`);
      }
      if (bill.status === 'OPEN' && !bill.tableClosedAt) {
        // A waiter ending service releases the table. Keep the bill OPEN so
        // the cashier can still settle it later, independent of new guests.
        await tx.bill.updateMany({ where: { id: bill.id, tenantId, status: 'OPEN', tableClosedAt: null }, data: { tableClosedAt: new Date() } });
        if (bill.tableId) await tx.restaurantTable.updateMany({ where: { id: bill.tableId, tenantId, status: 'OCCUPIED' }, data: { status: 'AVAILABLE' } });
      }
      return bill.id;
    });
    return this.get(billId, tenantId);
  }

  async delete(id: string, tenantId: string) {
    await this.prisma.$transaction(async (tx) => {
      const initial = await tx.bill.findFirst({ where: { id, tenantId }, select: { id: true, tableId: true } });
      if (!initial) throw new NotFoundException('Bill not found');
      if (initial.tableId) {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM RestaurantTable WHERE id = ${initial.tableId} AND tenantId = ${tenantId} FOR UPDATE`);
      }
      const bill = await tx.bill.findFirst({
        where: { id: initial.id, tenantId },
        select: {
          id: true,
          status: true,
          tableId: true,
          orders: {
            select: {
              id: true,
              status: true,
              _count: { select: { payments: true, kots: true, refunds: true, ledgerEntries: true } },
            },
          },
        },
      });
      if (!bill) throw new NotFoundException('Bill not found');
      if (bill.status !== 'OPEN') throw new BadRequestException('A closed bill cannot be deleted');
      if (bill.orders.some((order) => order.status !== 'DRAFT' || Object.values(order._count).some((count) => count > 0))) {
        throw new BadRequestException('Only bills with unsent draft orders and no payment or ledger history can be deleted');
      }

      await tx.bill.deleteMany({ where: { id: bill.id, tenantId, status: 'OPEN' } });
      if (bill.tableId) {
        const activeBill = await tx.bill.findFirst({ where: { tenantId, tableId: bill.tableId, status: 'OPEN', tableClosedAt: null }, select: { id: true } });
        if (!activeBill) await tx.restaurantTable.updateMany({ where: { id: bill.tableId, tenantId, status: 'OCCUPIED' }, data: { status: 'AVAILABLE' } });
      }
    });
    return { id, deleted: true };
  }

  private present(bill: Prisma.BillGetPayload<{ select: typeof billSelect }>) {
    const total = (key: 'subtotal' | 'discountAmount' | 'taxAmount' | 'totalAmount') => bill.orders.reduce((sum, order) => sum + Number(order[key]), 0);
    const payments = bill.orders.flatMap((order) => order.payments);
    const paidAmount = payments.reduce((sum, payment) => sum + Number(payment.amount), 0);
    const totalAmount = total('totalAmount');
    return {
      id: bill.id,
      billNumber: bill.billNumber.toString(),
      status: bill.status,
      printedAt: bill.printedAt,
      closedAt: bill.closedAt,
      tableClosedAt: bill.tableClosedAt,
      createdAt: bill.createdAt,
      updatedAt: bill.updatedAt,
      tableId: bill.tableId,
      table: bill.table,
      tableNumber: bill.table?.tableNumber ?? null,
      orderNumber: bill.orders.map((order) => order.orderNumber).sort((a, b) => a < b ? -1 : 1)[0]?.toString() ?? bill.billNumber.toString(),
      orderCount: bill.orders.length,
      orderIds: bill.orders.map((order) => order.id),
      orders: bill.orders.map((order) => ({
        id: order.id,
        totalAmount: order.totalAmount,
        payments: order.payments,
      })),
      orderStatuses: bill.orders.map((order) => order.status),
      paymentStatus: paidAmount >= totalAmount ? 'PAID' : paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID',
      subtotal: total('subtotal'),
      discountAmount: total('discountAmount'),
      taxAmount: total('taxAmount'),
      totalAmount,
      customer: bill.customerName ? { name: bill.customerName } : bill.orders.map((order) => order.customer).find(Boolean) ?? null,
      items: bill.orders.flatMap((order) => order.items.filter((item) => Number(item.quantity) > 0).map((item) => ({
        ...item,
        orderStatus: order.status,
        orderPaymentStatus: order.paymentStatus,
      }))),
      payments,
    };
  }
}
