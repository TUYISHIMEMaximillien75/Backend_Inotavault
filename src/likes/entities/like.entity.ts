import { Column, CreateDateColumn, DeleteDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

@Entity('likes')
export class Like {
    @PrimaryGeneratedColumn('uuid')
    id: 'string'

    @Index()
    @Column()
    song_id: string

    @Column()
    user_id: string

    @Column()
    name: string

    @CreateDateColumn()
    createdAt: Date

    @UpdateDateColumn()
    updatedAt: Date

    @DeleteDateColumn()
    deletedAt: Date
}
