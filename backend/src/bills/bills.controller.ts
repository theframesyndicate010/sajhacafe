import { Body, Controller, Delete, Get, Param, ParseEnumPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { BillStatus } from '@prisma/client';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsBoolean, IsDateString, IsInt, IsOptional, IsString, IsUUID, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { PermissionGuard } from '../permissions/permission.guard';
import { RequirePermission } from '../permissions/permissions.decorator';
import { BillsService } from './bills.service';

class PrintedBillDto {
  @IsDateString() updatedAt!: string;
}

class BillCustomerDto {
  @IsString() @MaxLength(150) customerName!: string;
}

class BillItemQuantityDto {
  @IsUUID() orderId!: string;
  @IsUUID() itemId!: string;
  @IsOptional() @IsBoolean() remove?: boolean;
  @ValidateIf((item: BillItemQuantityDto) => item.remove !== true)
  @IsInt() @Min(1) quantity?: number;
}

class UpdateBillItemsDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => BillItemQuantityDto)
  items!: BillItemQuantityDto[];
}

@Controller('bills')
@UseGuards(AuthGuard, PermissionGuard)
export class BillsController {
  constructor(private readonly bills: BillsService) {}

  @Get()
  @RequirePermission('orders.read')
  list(@Req() request: Request, @Query('status', new ParseEnumPipe(BillStatus, { optional: true })) status?: BillStatus) {
    return this.bills.list(request.tenantId!, status);
  }

  @Get(':id')
  @RequirePermission('orders.read')
  get(@Param('id') id: string, @Req() request: Request) {
    return this.bills.get(id, request.tenantId!);
  }

  @Post(':id/printed')
  @RequirePermission('bills.print')
  markPrinted(@Param('id') id: string, @Body() dto: PrintedBillDto, @Req() request: Request) {
    return this.bills.markPrinted(id, request.tenantId!, dto.updatedAt);
  }

  @Post(':id/customer')
  @RequirePermission('payments.create')
  updateCustomerName(@Param('id') id: string, @Body() dto: BillCustomerDto, @Req() request: Request) {
    return this.bills.updateCustomerName(id, dto.customerName, request.tenantId!);
  }

  @Post(':id/items')
  @RequirePermission('orders.update')
  updateItems(@Param('id') id: string, @Body() dto: UpdateBillItemsDto, @Req() request: Request) {
    return this.bills.updateItems(id, dto.items, request.tenantId!);
  }

  @Post(':id/close')
  @RequirePermission('orders.update')
  close(@Param('id') id: string, @Req() request: Request) {
    return this.bills.close(id, request.tenantId!);
  }

  @Delete(':id')
  @RequirePermission('bills.delete')
  delete(@Param('id') id: string, @Req() request: Request) {
    return this.bills.delete(id, request.tenantId!);
  }
}
